//! 基于模型的随机测试：对引擎和一个内存里的 BTreeMap 模型执行同样的随机操作，
//! 期间穿插重启、刷盘、合并、快照、清空、“崩溃拷贝”恢复，要求两边的结果始终完全一致。
//!
//! 伪随机数是确定性的（固定种子），失败时打印种子与步数即可复现。
//! 用环境变量 `STRATADB_MODEL_OPS` 调整每个种子的操作数（默认 150000）。

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use stratadb::engine::testutil::TempDir;
use stratadb::engine::{verify_dir, Db, Options, Snapshot, SyncPolicy, WriteBatch};
use stratadb::util::rng::Rng;

type Model = BTreeMap<Vec<u8>, (Vec<u8>, u64)>;

struct Harness {
    dir: TempDir,
    db: Option<Db>,
    model: Model,
    clock: Arc<AtomicU64>,
    now: u64,
    rng: Rng,
    seed: u64,
    step: u64,
    snapshots: Vec<(Snapshot, Model, u64)>,
    opts: Options,
}

fn live(model: &Model, now: u64) -> Vec<(Vec<u8>, Vec<u8>, u64)> {
    model.iter().filter(|(_, (_, x))| *x == 0 || *x > now).map(|(k, (v, x))| (k.clone(), v.clone(), *x)).collect()
}

fn scan_db(db: &Db, start: &[u8], end: Option<&[u8]>) -> Vec<(Vec<u8>, Vec<u8>, u64)> {
    let mut it = db.iter(start, end);
    let mut out = Vec::new();
    while let Some(x) = it.next().unwrap() {
        out.push(x);
    }
    out
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let name = e.file_name();
        if name == "LOCK" {
            continue;
        }
        // 后台线程可能刚好删掉了某个文件：拷贝失败的文件一定是已经不被引用的
        let _ = std::fs::copy(e.path(), to.join(name));
    }
}

impl Harness {
    fn new(seed: u64, tweak: impl FnOnce(&mut Options)) -> Harness {
        let clock = Arc::new(AtomicU64::new(1_000_000));
        let c = clock.clone();
        let mut opts = Options {
            memtable_size: 24 * 1024,
            block_size: 256,
            block_cache_bytes: 64 * 1024,
            sync: SyncPolicy::Never,
            target_file_size: 12 * 1024,
            level_base_bytes: 40 * 1024,
            level_multiplier: 3,
            l0_compaction_trigger: 3,
            clock: Some(Arc::new(move || c.load(Ordering::SeqCst))),
            ..Options::default()
        };
        tweak(&mut opts);
        let dir = TempDir::new(&format!("model-{seed}"));
        let db = Db::open(dir.path(), opts.clone()).unwrap();
        Harness { dir, db: Some(db), model: BTreeMap::new(), clock, now: 1_000_000, rng: Rng::new(seed), seed, step: 0, snapshots: Vec::new(), opts }
    }

    fn db(&self) -> &Db {
        self.db.as_ref().unwrap()
    }

    fn ctx(&self) -> String {
        format!("seed={} step={}", self.seed, self.step)
    }

    fn key(&mut self) -> Vec<u8> {
        // 键空间小而密，保证大量覆盖、删除后重写；偶尔用二进制键和共享前缀
        match self.rng.below(20) {
            0 => {
                let n = self.rng.below(4) as usize;
                self.rng.bytes(n)
            }
            1 => format!("p{}", "x".repeat(self.rng.below(40) as usize)).into_bytes(),
            _ => format!("key{:04}", self.rng.below(1500)).into_bytes(),
        }
    }

    fn value(&mut self) -> Vec<u8> {
        let n = match self.rng.below(50) {
            0 => self.rng.range(2000, 9000) as usize,
            1 => 0,
            _ => self.rng.below(120) as usize,
        };
        let mut v = self.rng.bytes(n);
        // 低熵内容让块里出现重复模式
        if self.rng.chance(1, 2) {
            for b in &mut v {
                *b = b'a' + (*b % 4);
            }
        }
        v
    }

    fn expire(&mut self) -> u64 {
        if self.rng.chance(1, 5) {
            self.now + self.rng.range(1, 5000)
        } else {
            0
        }
    }

    fn model_put(&mut self, k: &[u8], v: &[u8], x: u64) {
        self.model.insert(k.to_vec(), (v.to_vec(), x));
    }

    fn check_get(&mut self) {
        let k = self.key();
        let got = self.db().get_entry(&k).unwrap();
        let want = self.model.get(&k).filter(|(_, x)| *x == 0 || *x > self.now);
        match (got, want) {
            (None, None) => {}
            (Some(e), Some((v, x))) => {
                assert_eq!(&e.value, v, "{} get {:?}", self.ctx(), k);
                assert_eq!(e.expire, *x, "{} expire {:?}", self.ctx(), k);
            }
            (g, w) => panic!("{} get {:?}: 引擎={:?} 模型={:?}", self.ctx(), k, g.map(|e| e.value.len()), w.map(|(v, _)| v.len())),
        }
    }

    fn check_range(&mut self) {
        let mut a = self.key();
        let mut b = self.key();
        if a > b {
            std::mem::swap(&mut a, &mut b);
        }
        let end = if self.rng.chance(1, 6) { None } else { Some(b.clone()) };
        let got = scan_db(self.db(), &a, end.as_deref());
        let want: Vec<_> = live(&self.model, self.now).into_iter().filter(|(k, _, _)| k >= &a && end.as_ref().map(|e| k < e).unwrap_or(true)).collect();
        assert_eq!(got.len(), want.len(), "{} range {:?}..{:?}", self.ctx(), a, end);
        assert_eq!(got, want, "{} range {:?}..{:?}", self.ctx(), a, end);
    }

    fn check_all(&mut self) {
        let got = scan_db(self.db(), b"", None);
        let want = live(&self.model, self.now);
        if got != want {
            let gm: BTreeMap<_, _> = got.iter().map(|(k, v, x)| (k.clone(), (v.clone(), *x))).collect();
            let wm: BTreeMap<_, _> = want.iter().map(|(k, v, x)| (k.clone(), (v.clone(), *x))).collect();
            for (k, v) in &wm {
                if gm.get(k) != Some(v) {
                    panic!("{}: 键 {:?} 模型有、引擎{}", self.ctx(), String::from_utf8_lossy(k), if gm.contains_key(k) { "值不同" } else { "没有" });
                }
            }
            for k in gm.keys() {
                if !wm.contains_key(k) {
                    panic!("{}: 键 {:?} 引擎有、模型没有", self.ctx(), String::from_utf8_lossy(k));
                }
            }
            panic!("{}: 顺序不同", self.ctx());
        }
    }

    fn check_snapshots(&mut self) {
        for (snap, model, now) in &self.snapshots {
            let want = live(model, *now);
            let mut it = snap.iter(b"", None);
            let mut got = Vec::new();
            while let Some(x) = it.next().unwrap() {
                got.push(x);
            }
            assert_eq!(got.len(), want.len(), "{} 快照(seq={}) 的键数变了", self.ctx(), snap.seq());
            assert_eq!(got, want, "{} 快照内容变了", self.ctx());
            for (k, v, _) in want.iter().take(20) {
                assert_eq!(&snap.get(k).unwrap().unwrap().value, v);
            }
        }
    }

    fn reopen(&mut self) {
        self.check_snapshots();
        self.snapshots.clear();
        self.db = None;
        if self.rng.chance(1, 4) {
            let rep = verify_dir(self.dir.path()).unwrap();
            assert!(rep.ok(), "{} verify: {:?}", self.ctx(), rep.errors);
        }
        self.db = Some(Db::open(self.dir.path(), self.opts.clone()).unwrap_or_else(|e| panic!("{} reopen: {e}", self.ctx())));
        self.check_all();
    }

    /// 模拟崩溃：把数据目录原样拷走（相当于进程被杀时磁盘上的状态），打开拷贝并与模型比较。
    fn crash_copy(&mut self) {
        // 等冻结的内存表刷完，避免拷贝到一半的 SSTable 被当成孤儿（那也是合法的，只是让断言更简单）
        for _ in 0..2000 {
            if self.db().stats().imm_bytes == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        // 崩溃后重启时的系统时钟不早于崩溃前（时钟回拨的情形由专门的测试覆盖）
        self.clock.store(self.now, Ordering::SeqCst);
        let copy = TempDir::new(&format!("model-crash-{}", self.seed));
        let target = copy.path().join("db");
        // 合并线程可能在拷贝途中换版本；重试直到拿到一份清单与文件一致的拷贝
        for attempt in 0..50 {
            let _ = std::fs::remove_dir_all(&target);
            copy_dir(self.dir.path(), &target);
            match Db::open(&target, self.opts.clone()) {
                Ok(db) => {
                    let got = scan_db(&db, b"", None);
                    let want = live(&self.model, self.now);
                    assert_eq!(got.len(), want.len(), "{} 崩溃恢复后的键数", self.ctx());
                    assert_eq!(got, want, "{} 崩溃恢复后的内容", self.ctx());
                    return;
                }
                Err(e) if e.is_corruption() && attempt < 49 => {
                    // 拷贝与后台合并竞争：清单引用的文件在拷贝时已被替换。真实崩溃不会出现这种“撕裂的目录”。
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(e) => panic!("{} 崩溃拷贝无法打开：{e}", self.ctx()),
            }
        }
    }

    fn run(&mut self, ops: u64) {
        for step in 0..ops {
            self.step = step;
            let dice = self.rng.below(1000);
            match dice {
                0..=449 => {
                    let (k, v, x) = (self.key(), self.value(), self.expire());
                    if x == 0 {
                        self.db().put(&k, &v).unwrap();
                    } else {
                        self.db().put_with_expire(&k, &v, x).unwrap();
                    }
                    self.model_put(&k, &v, x);
                }
                450..=599 => {
                    let k = self.key();
                    self.db().delete(&k).unwrap();
                    self.model.remove(&k);
                }
                600..=659 => {
                    // 原子批次
                    let mut b = WriteBatch::new();
                    for _ in 0..self.rng.range(1, 12) {
                        let k = self.key();
                        if self.rng.chance(1, 3) {
                            b.delete(&k);
                            self.model.remove(&k);
                        } else {
                            let (v, x) = (self.value(), self.expire());
                            b.put(&k, &v, x);
                            self.model_put(&k, &v, x);
                        }
                    }
                    self.db().write(b).unwrap();
                }
                660..=699 => {
                    // 读-改-写事务：把值翻倍或删除，事务里的扫描要看到未提交的修改
                    let k = self.key();
                    let now = self.now;
                    let cur = self.model.get(&k).filter(|(_, x)| *x == 0 || *x > now).cloned();
                    let k2 = k.clone();
                    let expect_count = {
                        let mut m = self.model.clone();
                        match &cur {
                            Some((v, _)) if v.len() < 64 => {
                                let mut vv = v.clone();
                                vv.extend_from_slice(v);
                                m.insert(k.clone(), (vv, 0));
                            }
                            Some(_) => {
                                m.remove(&k);
                            }
                            None => {
                                m.insert(k.clone(), (b"init".to_vec(), 0));
                            }
                        }
                        let n = live(&m, now).len();
                        self.model = m;
                        n
                    };
                    let seen = self
                        .db()
                        .update(|t| {
                            match t.get(&k2)? {
                                Some(e) if e.value.len() < 64 => {
                                    let mut vv = e.value.clone();
                                    vv.extend_from_slice(&e.value);
                                    t.put(&k2, &vv, 0);
                                }
                                Some(_) => t.delete(&k2),
                                None => t.put(&k2, b"init", 0),
                            }
                            let mut n = 0usize;
                            t.scan(b"", None, &mut |_, _, _| {
                                n += 1;
                                true
                            })?;
                            Ok(n)
                        })
                        .unwrap();
                    assert_eq!(seen, expect_count, "{} 事务内扫描", self.ctx());
                }
                700..=849 => self.check_get(),
                850..=889 => self.check_range(),
                890..=909 => {
                    // 时间前进；偶尔尝试回拨（引擎应当无视）
                    if self.rng.chance(1, 5) {
                        self.clock.store(self.now - self.rng.below(5000).min(self.now), Ordering::SeqCst);
                    } else {
                        self.now += self.rng.range(1, 2500);
                        self.clock.store(self.now, Ordering::SeqCst);
                        // 让引擎“看到”这个时刻：高水位只在引擎读时钟时才更新
                        assert_eq!(self.db().now(), self.now);
                    }
                }
                910..=924 => self.db().flush().unwrap(),
                925..=934 => {
                    self.db().compact_once().unwrap();
                }
                935..=938 => self.db().compact_all().unwrap(),
                939..=948 => {
                    if self.snapshots.len() < 3 {
                        // 快照的“当前时间”固定在创建时刻
                        self.clock.store(self.now, Ordering::SeqCst);
                        let s = self.db().snapshot();
                        self.snapshots.push((s, self.model.clone(), self.now));
                    } else {
                        self.check_snapshots();
                        let i = self.rng.below(self.snapshots.len() as u64) as usize;
                        self.snapshots.remove(i);
                    }
                }
                949..=953 => self.check_snapshots(),
                954..=958 => self.reopen(),
                959..=961 => self.crash_copy(),
                962 => {
                    if self.rng.chance(1, 4) {
                        self.db().clear().unwrap();
                        self.model.clear();
                    }
                }
                963..=966 => self.check_all(),
                _ => {
                    // 最常见的读：存在的键
                    if let Some(k) = self.model.keys().nth(self.rng.below(self.model.len().max(1) as u64) as usize).cloned() {
                        let got = self.db().get_entry(&k).unwrap();
                        let want = self.model.get(&k).filter(|(_, x)| *x == 0 || *x > self.now).cloned();
                        assert_eq!(got.map(|e| (e.value, e.expire)), want, "{} get existing {:?}", self.ctx(), k);
                    }
                }
            }
        }
        self.check_all();
        self.check_snapshots();
        self.snapshots.clear();
        let st = self.db().stats();
        assert!(st.flush_error.is_none() && st.compaction_error.is_none() && st.fatal_error.is_none(), "{:?}", st);
        self.reopen();
        self.db = None;
        let rep = verify_dir(self.dir.path()).unwrap();
        assert!(rep.ok(), "{} 最终校验：{:?}", self.ctx(), rep.errors);
    }
}

fn ops() -> u64 {
    std::env::var("STRATADB_MODEL_OPS").ok().and_then(|v| v.parse().ok()).unwrap_or(150_000)
}

#[test]
fn model_with_background_compaction() {
    let mut h = Harness::new(0xC0FFEE, |_| {});
    h.run(ops());
}

#[test]
fn model_with_manual_compaction_only() {
    let mut h = Harness::new(20261219, |o| o.background_compaction = false);
    h.run(ops());
}

#[test]
fn model_with_tiny_blocks_and_files() {
    let mut h = Harness::new(7, |o| {
        o.block_size = 64;
        o.memtable_size = 6 * 1024;
        o.target_file_size = 3 * 1024;
        o.level_base_bytes = 10 * 1024;
        o.level_multiplier = 2;
        o.l0_compaction_trigger = 2;
        o.block_cache_bytes = 0;
    });
    h.run(ops() / 2);
}

#[test]
fn model_many_short_seeds() {
    for seed in 100..140u64 {
        let mut h = Harness::new(seed, |o| o.background_compaction = seed % 2 == 0);
        h.run(ops() / 60);
    }
}
