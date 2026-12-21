//! 数据库主体：打开与恢复、写入路径、读取路径、快照、事务式更新。

use super::batch::{Op, WriteBatch};
use super::cache::BlockCache;
use super::env::{self, Faults};
use super::format::{decode_value, encode_value, seek_ikey, split_ikey, KIND_DEL, KIND_PUT, MAX_KEY_LEN, MAX_SEQ};
use super::iter::{InternalIter, LevelIter, MemIter, MergingIter};
use super::logfile::{read_log, TailMode};
use super::memtable::{Found, MemTable};
use super::sstable::TableIter;
use super::version::{self, FileDesc, FileMeta, Manifest, Version, VersionEdit, NUM_LEVELS};
use super::wal::{wal_name, Wal, WAL_MAGIC};
use crate::i18n::{Error, Result};
use std::collections::BTreeMap;
use std::fs::File;
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// WAL 的落盘策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncPolicy {
    /// 每次写入在返回前 fsync（并发写入合并成一次 fsync）。
    Always,
    /// 后台每隔 N 毫秒 fsync 一次。
    Interval(u64),
    /// 不主动 fsync，由操作系统决定何时落盘。
    Never,
}

/// 扫描回调：(键, 值, 过期时间) → 是否继续。
pub type ScanFn<'a> = dyn FnMut(&[u8], &[u8], u64) -> bool + 'a;
/// 迭代器产出的一项：(键, 值, 过期时间)。
pub type Item = (Vec<u8>, Vec<u8>, u64);
pub type ClockFn = Arc<dyn Fn() -> u64 + Send + Sync>;
pub type EventFn = Arc<dyn Fn(&str, &Error) + Send + Sync>;

#[derive(Clone)]
pub struct Options {
    /// 内存表写到多大后冻结并刷盘。
    pub memtable_size: usize,
    pub block_size: usize,
    pub block_cache_bytes: usize,
    pub sync: SyncPolicy,
    /// 合并输出的单个文件的目标大小。
    pub target_file_size: u64,
    /// L1 的容量；之后每层乘以 `level_multiplier`。
    pub level_base_bytes: u64,
    pub level_multiplier: u64,
    /// L0 文件数达到多少触发合并。
    pub l0_compaction_trigger: usize,
    /// L0 文件数达到多少时暂停写入，等待合并。
    pub l0_stall_trigger: usize,
    pub bloom_bits_per_key: usize,
    /// 是否启动后台合并线程（测试里可以关掉后手动合并）。
    pub background_compaction: bool,
    /// 抢救模式：WAL 中间出现损坏时不拒绝打开，而是保留损坏点之前的内容。
    pub salvage_wal: bool,
    /// 清单文件超过这个大小就重写成一份快照（否则长期运行会无限增长）。
    pub manifest_rotate_bytes: u64,
    /// 时钟（Unix 毫秒）。None 表示系统时钟；测试可以注入。
    pub clock: Option<ClockFn>,
    /// 故障注入（测试用）。
    pub faults: Option<Arc<Faults>>,
    /// 后台任务失败时的回调（参数：任务名、错误）。
    pub on_bg_error: Option<EventFn>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            memtable_size: 16 << 20,
            block_size: 4096,
            block_cache_bytes: 64 << 20,
            sync: SyncPolicy::Always,
            target_file_size: 16 << 20,
            level_base_bytes: 64 << 20,
            level_multiplier: 10,
            l0_compaction_trigger: 4,
            l0_stall_trigger: 20,
            bloom_bits_per_key: 10,
            background_compaction: true,
            salvage_wal: false,
            manifest_rotate_bytes: 4 << 20,
            clock: None,
            faults: None,
            on_bg_error: None,
        }
    }
}

/// 一个存活的键的内容。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub value: Vec<u8>,
    /// 过期时间（Unix 毫秒），0 表示永不过期。
    pub expire: u64,
}

/// 读者看到的一致视图：两张内存表 + 一个文件版本。读者持有它期间，相关文件不会被删除。
pub struct SuperVersion {
    pub mem: Arc<MemTable>,
    pub imm: Option<Arc<MemTable>>,
    pub version: Arc<Version>,
}

pub(crate) struct State {
    pub version: Arc<Version>,
    pub manifest: Manifest,
    pub imm: Option<Arc<MemTable>>,
    /// 当前活动内存表对应的 WAL 编号。
    pub mem_wal_number: u64,
    /// FLUSHDB 每执行一次加一：进行中的刷盘 / 合并发现它变了就丢弃自己的结果。
    pub epoch: u64,
    pub flush_error: Option<Error>,
    pub compaction_error: Option<Error>,
    /// 每层下一次合并从哪个键之后开始挑文件（轮转）。
    pub compact_pointer: Vec<Vec<u8>>,
    /// 清单里当前记录的 log_number 与 last_seq（重写清单时要原样带上）。
    pub log_number: u64,
    pub flushed_seq: u64,
}

pub(crate) struct WriteState {
    pub mem: Arc<MemTable>,
    pub wal: Arc<Wal>,
}

#[derive(Default)]
pub(crate) struct Counters {
    pub flushes: AtomicU64,
    pub flush_bytes: AtomicU64,
    pub compactions: AtomicU64,
    pub trivial_moves: AtomicU64,
    pub compaction_bytes_in: AtomicU64,
    pub compaction_bytes_out: AtomicU64,
    pub compaction_dropped: AtomicU64,
    pub compaction_last_ms: AtomicU64,
    pub compaction_total_ms: AtomicU64,
    pub compaction_running: AtomicBool,
    pub stalls: AtomicU64,
    pub stall_ms: AtomicU64,
    pub wal_bytes: AtomicU64,
    pub writes: AtomicU64,
    pub bloom_skips: AtomicU64,
}

/// 打开时的恢复情况。
#[derive(Clone, Debug, Default)]
pub struct RecoveryInfo {
    pub wal_files: u64,
    pub wal_records: u64,
    pub wal_ops: u64,
    /// 尾部被丢弃的字节数（写了一半的记录）。
    pub wal_dropped_bytes: u64,
    /// 是否在抢救模式下跳过了损坏的内容。
    pub salvaged: bool,
    pub tables: u64,
    pub duration_ms: u64,
    pub fresh: bool,
}

pub(crate) struct DbInner {
    pub dir: PathBuf,
    pub opts: Options,
    _lock: File,
    pub cache: Arc<BlockCache>,
    pub write: Mutex<WriteState>,
    pub state: Mutex<State>,
    pub cond: Condvar,
    pub sv: RwLock<Arc<SuperVersion>>,
    pub visible_seq: AtomicU64,
    pub next_file: AtomicU64,
    clock_hw: AtomicU64,
    current_wal: Mutex<Arc<Wal>>,
    pub shutdown: AtomicBool,
    fatal: Mutex<Option<Error>>,
    pub compaction_lock: Mutex<()>,
    pub counters: Counters,
    pub recovery: RecoveryInfo,
}

pub struct Db {
    pub(crate) inner: Arc<DbInner>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Debug, Default)]
pub struct LevelStats {
    pub level: usize,
    pub files: usize,
    pub bytes: u64,
    pub entries: u64,
    pub target_bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct DbStats {
    pub levels: Vec<LevelStats>,
    pub sst_files: usize,
    pub sst_bytes: u64,
    pub sst_entries: u64,
    pub memtable_bytes: usize,
    pub memtable_entries: usize,
    pub imm_bytes: usize,
    pub wal_bytes: u64,
    pub index_filter_bytes: usize,
    pub cache_used: usize,
    pub cache_capacity: usize,
    pub cache_hits: u64,
    pub cache_misses: u64,
    pub cache_evictions: u64,
    pub last_seq: u64,
    pub flushes: u64,
    pub flush_bytes: u64,
    pub compactions: u64,
    pub trivial_moves: u64,
    pub compaction_bytes_in: u64,
    pub compaction_bytes_out: u64,
    pub compaction_dropped: u64,
    pub compaction_last_ms: u64,
    pub compaction_total_ms: u64,
    pub compaction_running: bool,
    pub stalls: u64,
    pub stall_ms: u64,
    pub wal_written_bytes: u64,
    pub writes: u64,
    pub disk_bytes: u64,
    pub flush_error: Option<Error>,
    pub compaction_error: Option<Error>,
    pub fatal_error: Option<Error>,
    /// 键数量的估计值（各文件与内存表的记录数之和，含旧版本与删除标记）。
    pub approx_keys: u64,
}

/// 目录里所有普通文件的大小之和。
pub fn dir_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir).map(|rd| rd.flatten().filter_map(|e| e.metadata().ok()).filter(|m| m.is_file()).map(|m| m.len()).sum()).unwrap_or(0)
}

/// 解析数据目录里的文件名。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FileKind {
    Sst(u64),
    Wal(u64),
    Manifest(u64),
    Temp,
    Other,
}

pub(crate) fn classify(name: &str) -> FileKind {
    // 编号至少 6 位（不足补零），超过 999999 后自然变长
    let num = |s: &str| if (6..=19).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) { s.parse::<u64>().ok() } else { None };
    if let Some(n) = name.strip_suffix(".sst").and_then(num) {
        FileKind::Sst(n)
    } else if let Some(n) = name.strip_suffix(".wal").and_then(num) {
        FileKind::Wal(n)
    } else if let Some(n) = name.strip_prefix("MANIFEST-").and_then(num) {
        FileKind::Manifest(n)
    } else if name.ends_with(".tmp") {
        FileKind::Temp
    } else {
        FileKind::Other
    }
}

pub(crate) fn list_dir(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for e in std::fs::read_dir(dir).map_err(|e| Error::io(dir.display(), e))? {
        let e = e.map_err(|e| Error::io(dir.display(), e))?;
        names.push(e.file_name().to_string_lossy().to_string());
    }
    names.sort();
    Ok(names)
}

/// 打开数据目录的锁文件并加独占锁；已被其他进程持有时返回 `locked` 错误。
pub(crate) fn acquire_lock(dir: &Path) -> Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let p = dir.join("LOCK");
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(&p).map_err(|e| Error::io(p.display(), e))?;
    match f.try_lock() {
        Ok(()) => Ok(f),
        Err(std::fs::TryLockError::WouldBlock) => Err(Error::new("locked", "err.locked", vec![("dir", dir.display().to_string())])),
        Err(std::fs::TryLockError::Error(e)) => Err(Error::io(p.display(), e)),
    }
}

impl DbInner {
    /// 单调不减的当前时间（Unix 毫秒）。系统时钟回拨时停在高水位，直到真实时间追上。
    pub fn now(&self) -> u64 {
        let t = match &self.opts.clock {
            Some(c) => c(),
            None => crate::util::system_now_ms(),
        };
        self.clock_hw.fetch_max(t, Ordering::AcqRel).max(t)
    }

    pub fn fatal_error(&self) -> Option<Error> {
        lock(&self.fatal).clone()
    }

    fn set_fatal(&self, e: &Error) {
        let mut f = lock(&self.fatal);
        if f.is_none() {
            *f = Some(Error::new("readonly", "err.fatal", vec![("detail", e.localized(crate::i18n::Lang::En))]));
        }
    }

    pub(crate) fn report_bg(&self, task: &str, e: &Error) {
        if let Some(cb) = &self.opts.on_bg_error {
            cb(task, e);
        }
    }

    pub fn new_file_number(&self) -> u64 {
        self.next_file.fetch_add(1, Ordering::SeqCst)
    }

    pub fn level_target(&self, level: usize) -> u64 {
        let mut t = self.opts.level_base_bytes.max(1);
        for _ in 1..level {
            t = t.saturating_mul(self.opts.level_multiplier.max(2));
        }
        t
    }

    /// 取得一致的 (视图, 序列号)。视图在读序列号前后没有变化，才能保证它包含序列号以内的全部数据。
    pub fn acquire(&self) -> (Arc<SuperVersion>, u64) {
        loop {
            let sv = self.sv.read().unwrap_or_else(|e| e.into_inner()).clone();
            let seq = self.visible_seq.load(Ordering::Acquire);
            if Arc::ptr_eq(&sv, &self.sv.read().unwrap_or_else(|e| e.into_inner())) {
                return (sv, seq);
            }
        }
    }

    pub(crate) fn install_sv(&self, st: &State, mem: Arc<MemTable>) {
        let sv = Arc::new(SuperVersion { mem, imm: st.imm.clone(), version: st.version.clone() });
        *self.sv.write().unwrap_or_else(|e| e.into_inner()) = sv;
    }

    pub(crate) fn current_mem(&self) -> Arc<MemTable> {
        self.sv.read().unwrap_or_else(|e| e.into_inner()).mem.clone()
    }

    /// 在视图里查找键在 `seq` 以内最新的版本（可能是删除标记）。
    pub fn find(&self, sv: &SuperVersion, key: &[u8], seq: u64) -> Result<Option<Found>> {
        if let Some(f) = sv.mem.get(key, seq) {
            return Ok(Some(f));
        }
        if let Some(imm) = &sv.imm {
            if let Some(f) = imm.get(key, seq) {
                return Ok(Some(f));
            }
        }
        for f in &sv.version.levels[0] {
            if f.smallest_user() <= key && key <= f.largest_user() && f.min_seq <= seq {
                if !f.table.may_contain(key) {
                    self.counters.bloom_skips.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                if let Some(found) = f.table.get(key, seq)? {
                    return Ok(Some(found));
                }
            }
        }
        for level in 1..NUM_LEVELS {
            if let Some(f) = sv.version.find_in_level(level, key) {
                if let Some(found) = f.table.get(key, seq)? {
                    return Ok(Some(found));
                }
            }
        }
        Ok(None)
    }

    /// 把查找结果解释成“存活的键”：删除标记和已过期的都算不存在。
    pub fn live(found: Option<Found>, now: u64, file_hint: &str) -> Result<Option<Entry>> {
        match found {
            Some(f) if f.kind == KIND_PUT => {
                let (expire, v) =
                    decode_value(&f.value).ok_or_else(|| Error::corruption("err.corrupt.sst_content", vec![("file", file_hint.to_string()), ("detail", "value encoding".to_string())]))?;
                if expire != 0 && expire <= now {
                    Ok(None)
                } else {
                    Ok(Some(Entry { value: v.to_vec(), expire }))
                }
            }
            _ => Ok(None),
        }
    }

    pub(crate) fn internal_iter(&self, sv: &SuperVersion, fill_cache: bool) -> MergingIter {
        let mut children: Vec<Box<dyn InternalIter>> = Vec::new();
        children.push(Box::new(MemIter::new(sv.mem.clone())));
        if let Some(imm) = &sv.imm {
            children.push(Box::new(MemIter::new(imm.clone())));
        }
        for f in &sv.version.levels[0] {
            children.push(Box::new(TableIter::new(f.table.clone(), fill_cache)));
        }
        for level in 1..NUM_LEVELS {
            let files = &sv.version.levels[level];
            if !files.is_empty() {
                children.push(Box::new(LevelIter::new(files.iter().map(|f| (f.largest.clone(), f.table.clone())).collect(), fill_cache)));
            }
        }
        MergingIter::new(children)
    }

    fn make_iter(&self, sv: Arc<SuperVersion>, seq: u64, start: &[u8], end: Option<Vec<u8>>, now: u64) -> DbIter {
        let merged = self.internal_iter(&sv, true);
        DbIter { merged, seq, end, now, start: Some(start.to_vec()), _sv: sv, done: false }
    }

    /// 需要时冻结内存表、等待刷盘。调用方持有写锁。
    fn make_room(&self, ws: &mut WriteState, force: bool) -> Result<()> {
        let mut force = force;
        let mut waited: Option<Instant> = None;
        loop {
            if let Some(e) = self.fatal_error() {
                return Err(e);
            }
            if !force && ws.mem.approx_size() < self.opts.memtable_size {
                break;
            }
            if force && ws.mem.is_empty() {
                break;
            }
            let mut st = lock(&self.state);
            let l0 = st.version.levels[0].len();
            // 没有后台合并线程时（测试配置）不能因为 L0 积压而等待：没有人会来消化它
            if st.imm.is_some() || (self.opts.background_compaction && l0 >= self.opts.l0_stall_trigger) {
                // 上一张内存表还没刷完，或者 L0 积压太多：等后台线程
                if st.imm.is_some() {
                    if let Some(e) = &st.flush_error {
                        return Err(Error::new("io", "err.write_stalled", vec![("detail", e.localized(crate::i18n::Lang::En))]));
                    }
                } else if let Some(e) = &st.compaction_error {
                    return Err(Error::new("io", "err.write_stalled", vec![("detail", e.localized(crate::i18n::Lang::En))]));
                }
                if self.shutdown.load(Ordering::Acquire) {
                    return Err(Error::new("shutdown", "err.shutting_down", vec![]));
                }
                if waited.is_none() {
                    waited = Some(Instant::now());
                    self.counters.stalls.fetch_add(1, Ordering::Relaxed);
                }
                self.cond.notify_all();
                st = self.cond.wait_timeout(st, Duration::from_millis(50)).unwrap_or_else(|e| e.into_inner()).0;
                drop(st);
                continue;
            }
            // 冻结当前内存表，换新的 WAL
            if let Err(e) = ws.wal.sync_all() {
                self.set_fatal(&e);
                return Err(e);
            }
            let number = self.new_file_number();
            let wal = Arc::new(Wal::create(&self.dir, number, self.opts.faults.clone())?);
            let mem = Arc::new(MemTable::new(number));
            st.imm = Some(ws.mem.clone());
            st.mem_wal_number = number;
            ws.mem = mem;
            ws.wal = wal;
            *lock(&self.current_wal) = ws.wal.clone();
            self.install_sv(&st, ws.mem.clone());
            self.cond.notify_all();
            force = false;
        }
        if let Some(t) = waited {
            self.counters.stall_ms.fetch_add(t.elapsed().as_millis() as u64, Ordering::Relaxed);
        }
        Ok(())
    }

    /// 写 WAL、写内存表、发布序列号。调用方持有写锁。返回用于等待落盘的 (WAL, 偏移)。
    fn commit_locked(&self, ws: &mut WriteState, batch: &WriteBatch) -> Result<(Arc<Wal>, u64)> {
        for op in &batch.ops {
            if op.key().len() > MAX_KEY_LEN {
                return Err(Error::invalid("err.key_too_large", vec![("max", MAX_KEY_LEN.to_string())]));
            }
        }
        self.make_room(ws, false)?;
        let first = self.visible_seq.load(Ordering::Acquire) + 1;
        let last = first + batch.len() as u64 - 1;
        if last > MAX_SEQ {
            return Err(Error::new("exhausted", "err.seq_exhausted", vec![]));
        }
        let payload = batch.encode(first);
        let end = match ws.wal.append(&payload) {
            Ok(end) => end,
            Err(e) => {
                if ws.wal.is_broken() {
                    self.set_fatal(&e);
                }
                return Err(e);
            }
        };
        self.counters.wal_bytes.fetch_add(payload.len() as u64 + 12, Ordering::Relaxed);
        self.counters.writes.fetch_add(batch.len() as u64, Ordering::Relaxed);
        let mut items = Vec::with_capacity(batch.len());
        for (i, op) in batch.ops.iter().enumerate() {
            let seq = first + i as u64;
            match op {
                Op::Put { key, value, expire } => items.push((key.clone(), seq, KIND_PUT, encode_value(*expire, value))),
                Op::Del { key } => items.push((key.clone(), seq, KIND_DEL, Vec::new())),
            }
        }
        ws.mem.insert_many(items);
        self.visible_seq.store(last, Ordering::Release);
        Ok((ws.wal.clone(), end))
    }

    fn wait_durable(&self, wal: &Wal, end: u64) -> Result<()> {
        if self.opts.sync == SyncPolicy::Always {
            if let Err(e) = wal.sync_upto(end) {
                self.set_fatal(&e);
                return Err(e);
            }
        }
        Ok(())
    }
}

/// 按键序产出存活的键值，基于创建时的快照。
pub struct DbIter {
    merged: MergingIter,
    seq: u64,
    end: Option<Vec<u8>>,
    now: u64,
    start: Option<Vec<u8>>,
    _sv: Arc<SuperVersion>,
    done: bool,
}

impl DbIter {
    /// 下一个存活的 (键, 值, 过期时间)。
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Result<Option<Item>> {
        self.next_inner(true)
    }

    /// 沿同一快照前进，只复制键，仍检查版本、删除标记和过期时间。
    pub fn next_key(&mut self) -> Result<Option<(Vec<u8>, u64)>> {
        Ok(self.next_inner(false)?.map(|(key, _, expire)| (key, expire)))
    }

    fn next_inner(&mut self, copy_value: bool) -> Result<Option<Item>> {
        if self.done {
            return Ok(None);
        }
        if let Some(start) = self.start.take() {
            self.merged.seek(&seek_ikey(&start, MAX_SEQ))?;
        }
        loop {
            if !self.merged.valid() {
                self.done = true;
                return Ok(None);
            }
            let (user, seq, kind) = split_ikey(self.merged.key());
            if let Some(end) = &self.end {
                if user >= end.as_slice() {
                    self.done = true;
                    return Ok(None);
                }
            }
            if seq > self.seq {
                self.merged.next()?; // 比快照新，跳过
                continue;
            }
            // 这是该用户键对快照可见的最新版本
            let user = user.to_vec();
            let mut out = None;
            if kind == KIND_PUT {
                let (expire, v) =
                    decode_value(self.merged.value()).ok_or_else(|| Error::corruption("err.corrupt.sst_content", vec![("file", "?".to_string()), ("detail", "value encoding".to_string())]))?;
                if expire == 0 || expire > self.now {
                    out = Some((if copy_value { v.to_vec() } else { Vec::new() }, expire));
                }
            }
            // 跳过这个用户键剩下的旧版本
            loop {
                self.merged.next()?;
                if !self.merged.valid() || split_ikey(self.merged.key()).0 != user.as_slice() {
                    break;
                }
            }
            if let Some((v, expire)) = out {
                return Ok(Some((user, v, expire)));
            }
        }
    }
}

/// 时间点快照。持有期间它引用的内存表和文件不会被回收。
pub struct Snapshot {
    inner: Arc<DbInner>,
    sv: Arc<SuperVersion>,
    seq: u64,
    now: u64,
}

impl Snapshot {
    pub fn seq(&self) -> u64 {
        self.seq
    }

    /// 快照创建时的时间（过期判断以它为准）。
    pub fn now(&self) -> u64 {
        self.now
    }

    pub fn get(&self, key: &[u8]) -> Result<Option<Entry>> {
        DbInner::live(self.inner.find(&self.sv, key, self.seq)?, self.now, "?")
    }

    /// 遍历 [start, end)；`end` 为 None 表示到末尾。
    pub fn iter(&self, start: &[u8], end: Option<&[u8]>) -> DbIter {
        self.inner.make_iter(self.sv.clone(), self.seq, start, end.map(|e| e.to_vec()), self.now)
    }
}

/// 在写锁保护下执行的“读-改-写”事务：读到的是最新状态，累积的写入作为一个批次原子提交。
pub struct Txn<'a> {
    inner: &'a DbInner,
    sv: Arc<SuperVersion>,
    seq: u64,
    now: u64,
    batch: WriteBatch,
    /// 本事务内尚未提交的写入（None = 删除），后续读取要先看这里。
    overlay: BTreeMap<Vec<u8>, Option<Entry>>,
}

impl Txn<'_> {
    pub fn now(&self) -> u64 {
        self.now
    }

    pub fn get(&mut self, key: &[u8]) -> Result<Option<Entry>> {
        if let Some(v) = self.overlay.get(key) {
            return Ok(v.clone().filter(|e| e.expire == 0 || e.expire > self.now));
        }
        DbInner::live(self.inner.find(&self.sv, key, self.seq)?, self.now, "?")
    }

    /// 键最新版本的序列号（含删除标记）；从未写过或已被合并清除时为 None。WATCH 用它检测变化。
    pub fn latest_seq(&mut self, key: &[u8]) -> Result<Option<u64>> {
        if self.overlay.contains_key(key) {
            return Ok(Some(u64::MAX));
        }
        Ok(self.inner.find(&self.sv, key, self.seq)?.map(|f| f.seq))
    }

    /// 写入。`expire` 为 0 表示永不过期；已经过去的过期时间等价于删除。
    pub fn put(&mut self, key: &[u8], value: &[u8], expire: u64) {
        if expire != 0 && expire <= self.now {
            self.delete(key);
            return;
        }
        self.batch.put(key, value, expire);
        self.overlay.insert(key.to_vec(), Some(Entry { value: value.to_vec(), expire }));
    }

    pub fn delete(&mut self, key: &[u8]) {
        self.batch.delete(key);
        self.overlay.insert(key.to_vec(), None);
    }

    pub fn pending_ops(&self) -> usize {
        self.batch.len()
    }

    pub fn pending_bytes(&self) -> usize {
        self.batch.approx_bytes()
    }

    /// 按键序遍历 [start, end) 里存活的键（已合并本事务未提交的写入）。回调返回 false 时停止。
    pub fn scan(&mut self, start: &[u8], end: Option<&[u8]>, f: &mut ScanFn) -> Result<()> {
        let mut it = self.inner.make_iter(self.sv.clone(), self.seq, start, end.map(|e| e.to_vec()), self.now);
        if self.overlay.is_empty() {
            while let Some((k, v, x)) = it.next()? {
                if !f(&k, &v, x) {
                    break;
                }
            }
            return Ok(());
        }
        let upper = match end {
            Some(e) => Bound::Excluded(e.to_vec()),
            None => Bound::Unbounded,
        };
        if let Some(e) = end {
            if e <= start {
                return Ok(());
            }
        }
        let mut ov = self.overlay.range::<Vec<u8>, _>((Bound::Included(start.to_vec()), upper)).peekable();
        let mut cur = it.next()?;
        let now = self.now;
        loop {
            let take_overlay = match (&cur, ov.peek()) {
                (None, None) => break,
                (Some(_), None) => false,
                (None, Some(_)) => true,
                (Some((dk, _, _)), Some((ok, _))) => ok.as_slice() <= dk.as_slice(),
            };
            if take_overlay {
                let (ok, oe) = ov.next().unwrap_or_else(|| unreachable!());
                if let Some((dk, _, _)) = &cur {
                    if dk == ok {
                        cur = it.next()?; // 被本事务覆盖
                    }
                }
                if let Some(e) = oe {
                    if (e.expire == 0 || e.expire > now) && !f(ok, &e.value, e.expire) {
                        break;
                    }
                }
            } else if let Some((dk, dv, dx)) = cur.take() {
                if !f(&dk, &dv, dx) {
                    break;
                }
                cur = it.next()?;
            }
        }
        Ok(())
    }
}

impl Db {
    /// 打开（必要时创建）数据目录，回放 WAL 完成崩溃恢复，并启动后台线程。
    pub fn open(dir: &Path, opts: Options) -> Result<Db> {
        let started = Instant::now();
        env::create_dir_all(dir).map_err(|e| Error::io(dir.display(), e))?;
        let lock_file = acquire_lock(dir)?;
        let cache = Arc::new(BlockCache::new(opts.block_cache_bytes));
        let names = list_dir(dir)?;
        let manifest_state = version::load_manifest(dir)?;
        let mut info = RecoveryInfo::default();

        let mut st0 = match manifest_state {
            Some(s) => s,
            None => {
                // 没有 CURRENT：只有在目录里确实没有数据文件时才当作新库
                if names.iter().any(|n| matches!(classify(n), FileKind::Sst(_) | FileKind::Wal(_))) {
                    return Err(Error::corruption("err.corrupt.current", vec![("file", "CURRENT".to_string())]));
                }
                info.fresh = true;
                version::ManifestState { next_file: 1, ..Default::default() }
            }
        };

        // 打开清单里的所有表文件
        let mut files: Vec<(usize, Arc<FileMeta>)> = Vec::new();
        for d in &st0.files {
            files.push((d.level, version::open_file(dir, d, Some(cache.clone()))?));
        }
        let mut ver = Version::empty().apply(&VersionEdit::default(), &files);
        ver.check_invariants().map_err(|d| Error::corruption("err.corrupt.manifest", vec![("file", "MANIFEST".to_string()), ("detail", d)]))?;
        info.tables = files.len() as u64;

        // 文件编号必须大于目录里已有的任何编号（包括孤儿文件），避免覆盖
        let mut max_number = st0.next_file.saturating_sub(1).max(st0.manifest_number);
        let mut wals: Vec<u64> = Vec::new();
        for n in &names {
            match classify(n) {
                FileKind::Sst(x) | FileKind::Manifest(x) => max_number = max_number.max(x),
                FileKind::Wal(x) => {
                    max_number = max_number.max(x);
                    if x >= st0.log_number {
                        wals.push(x);
                    }
                }
                _ => {}
            }
        }
        wals.sort();
        let next_file = AtomicU64::new(max_number + 1);
        // 清单记录的 log_number 对应的 WAL 在正常运行时一定存在（它在被登记之前就已创建，
        // 只有在更新的 log_number 落盘之后才会被删除）。找不到说明清单是过期的或日志被删了。
        if !info.fresh && !wals.contains(&st0.log_number) {
            return Err(Error::corruption("err.corrupt.missing_file", vec![("file", wal_name(st0.log_number))]));
        }
        // WAL 里的序列号必须从清单记录的位置开始逐条连续：中间少一条记录或少一个文件都能发现
        let mut expected = st0.last_seq + 1;
        let mut last_seq = st0.last_seq;
        for f in ver.levels.iter().flatten() {
            last_seq = last_seq.max(f.max_seq);
        }

        // 回放 WAL
        let mut mem = Arc::new(MemTable::new(0));
        let mut new_tables: Vec<(usize, Arc<FileMeta>)> = Vec::new();
        let mut stop = false;
        for (i, number) in wals.iter().enumerate() {
            if stop {
                break;
            }
            let path = dir.join(wal_name(*number));
            let is_last = i + 1 == wals.len();
            let mode = if opts.salvage_wal {
                TailMode::Salvage
            } else if is_last {
                TailMode::TornTail
            } else {
                TailMode::Strict
            };
            let log = read_log(&path, WAL_MAGIC, mode)?;
            info.wal_files += 1;
            info.wal_dropped_bytes += log.dropped;
            if log.dropped > 0 && opts.salvage_wal {
                info.salvaged = true;
                // 中间的日志被截短：之后的日志不能再回放，否则历史会出现空洞
                stop = !is_last;
            }
            for r in &log.records {
                let bad = || Error::corruption("err.corrupt.wal_batch", vec![("file", wal_name(*number)), ("offset", r.start.to_string())]);
                let decoded = super::batch::WriteBatch::decode(&log.data[r.clone()]);
                let (seq, ops) = match decoded {
                    Some(x) if x.0 == expected && x.0 + x.1.len() as u64 <= MAX_SEQ + 1 => x,
                    _ if opts.salvage_wal => {
                        info.salvaged = true;
                        stop = true;
                        break;
                    }
                    _ => return Err(bad()),
                };
                let mut items = Vec::with_capacity(ops.len());
                let n = ops.len() as u64;
                for (j, op) in ops.into_iter().enumerate() {
                    let s = seq + j as u64;
                    match op {
                        Op::Put { key, value, expire } => items.push((key, s, KIND_PUT, encode_value(expire, &value))),
                        Op::Del { key } => items.push((key, s, KIND_DEL, Vec::new())),
                    }
                }
                mem.insert_many(items);
                expected = seq + n;
                if n > 0 {
                    last_seq = last_seq.max(seq + n - 1);
                }
                info.wal_records += 1;
                info.wal_ops += n;
                if mem.approx_size() >= opts.memtable_size {
                    let id = next_file.fetch_add(1, Ordering::SeqCst);
                    if let Some(f) = super::compaction::write_memtable(dir, &opts, &cache, &mem, id, u64::MAX, 0)? {
                        new_tables.push((0, f));
                    }
                    mem = Arc::new(MemTable::new(0));
                }
            }
        }
        if !mem.is_empty() {
            let id = next_file.fetch_add(1, Ordering::SeqCst);
            if let Some(f) = super::compaction::write_memtable(dir, &opts, &cache, &mem, id, u64::MAX, 0)? {
                new_tables.push((0, f));
            }
        }
        if !new_tables.is_empty() {
            ver = ver.apply(&VersionEdit::default(), &new_tables);
        }

        // 新的 WAL 与新的清单（完整快照），然后原子切换 CURRENT
        let clock_now = match &opts.clock {
            Some(c) => c(),
            None => crate::util::system_now_ms(),
        };
        let clock_hw = st0.clock.max(clock_now);
        let wal_number = next_file.fetch_add(1, Ordering::SeqCst);
        let wal = Arc::new(Wal::create(dir, wal_number, opts.faults.clone())?);
        let manifest_number = next_file.fetch_add(1, Ordering::SeqCst);
        let snapshot = VersionEdit {
            log_number: Some(wal_number),
            next_file: Some(next_file.load(Ordering::SeqCst)),
            last_seq: Some(last_seq),
            clock: Some(clock_hw),
            clear_all: true,
            deleted: Vec::new(),
            added: ver.all_files().iter().map(|(l, f)| FileDesc::of(*l, f)).collect(),
        };
        let manifest = match Manifest::create(dir, manifest_number, &snapshot, opts.faults.clone()) {
            Ok(m) => m,
            Err(e) => {
                let _ = std::fs::remove_file(wal.path());
                return Err(e);
            }
        };
        if let Some(e) = &manifest.dir_sync_error {
            // CURRENT 已经指向新清单（它是完整的快照），磁盘上的状态是一致的；但落盘没有保证，不能继续
            return Err(e.clone());
        }
        st0.files.clear();

        // 清理：旧 WAL、旧清单、不在清单里的表文件、临时文件
        let live: std::collections::HashSet<u64> = ver.levels.iter().flatten().map(|f| f.id).collect();
        for n in list_dir(dir)? {
            let remove = match classify(&n) {
                FileKind::Sst(x) => !live.contains(&x),
                FileKind::Wal(x) => x < wal_number,
                FileKind::Manifest(x) => x != manifest_number,
                FileKind::Temp => true,
                FileKind::Other => false,
            };
            if remove {
                let _ = std::fs::remove_file(dir.join(&n));
            }
        }
        let _ = env::sync_dir(dir);

        let mem = Arc::new(MemTable::new(wal_number));
        let version = Arc::new(ver);
        info.duration_ms = started.elapsed().as_millis() as u64;
        let state = State {
            version: version.clone(),
            manifest,
            imm: None,
            mem_wal_number: wal_number,
            epoch: 0,
            flush_error: None,
            compaction_error: None,
            compact_pointer: vec![Vec::new(); NUM_LEVELS],
            log_number: wal_number,
            flushed_seq: last_seq,
        };
        let inner = Arc::new(DbInner {
            dir: dir.to_path_buf(),
            _lock: lock_file,
            cache,
            write: Mutex::new(WriteState { mem: mem.clone(), wal: wal.clone() }),
            state: Mutex::new(state),
            cond: Condvar::new(),
            sv: RwLock::new(Arc::new(SuperVersion { mem, imm: None, version })),
            visible_seq: AtomicU64::new(last_seq),
            next_file,
            clock_hw: AtomicU64::new(clock_hw),
            current_wal: Mutex::new(wal),
            shutdown: AtomicBool::new(false),
            fatal: Mutex::new(None),
            compaction_lock: Mutex::new(()),
            counters: Counters::default(),
            recovery: info,
            opts,
        });

        let mut threads = Vec::new();
        let spawn = |name: &str, f: Box<dyn FnOnce() + Send>| std::thread::Builder::new().name(name.to_string()).spawn(f).map_err(|e| Error::io("thread", e));
        {
            let i = inner.clone();
            threads.push(spawn("strata-flush", Box::new(move || super::compaction::flush_loop(i)))?);
        }
        if inner.opts.background_compaction {
            let i = inner.clone();
            threads.push(spawn("strata-compact", Box::new(move || super::compaction::compaction_loop(i)))?);
        }
        if let SyncPolicy::Interval(ms) = inner.opts.sync {
            let i = inner.clone();
            threads.push(spawn("strata-sync", Box::new(move || sync_loop(i, ms.max(1))))?);
        }
        Ok(Db { inner, threads: Mutex::new(threads) })
    }

    pub fn recovery_info(&self) -> &RecoveryInfo {
        &self.inner.recovery
    }

    pub fn dir(&self) -> &Path {
        &self.inner.dir
    }

    pub fn options(&self) -> &Options {
        &self.inner.opts
    }

    /// 当前时间（单调不减，Unix 毫秒）。
    pub fn now(&self) -> u64 {
        self.inner.now()
    }

    pub fn snapshot(&self) -> Snapshot {
        let (sv, seq) = self.inner.acquire();
        Snapshot { inner: self.inner.clone(), sv, seq, now: self.inner.now() }
    }

    pub fn get_entry(&self, key: &[u8]) -> Result<Option<Entry>> {
        let (sv, seq) = self.inner.acquire();
        DbInner::live(self.inner.find(&sv, key, seq)?, self.inner.now(), "?")
    }

    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        Ok(self.get_entry(key)?.map(|e| e.value))
    }

    /// 键最新版本的序列号（含删除标记）；从未写过或已被合并清除时为 None。WATCH 用它检测变化。
    pub fn latest_seq(&self, key: &[u8]) -> Result<Option<u64>> {
        let (sv, seq) = self.inner.acquire();
        Ok(self.inner.find(&sv, key, seq)?.map(|f| f.seq))
    }

    /// 原子地应用一个批次。按落盘策略，返回时数据可能已经 fsync（always）或只是交给了操作系统。
    pub fn write(&self, batch: WriteBatch) -> Result<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let (wal, end) = {
            let mut ws = lock(&self.inner.write);
            self.inner.commit_locked(&mut ws, &batch)?
        };
        self.inner.wait_durable(&wal, end)
    }

    pub fn put(&self, key: &[u8], value: &[u8]) -> Result<()> {
        let mut b = WriteBatch::new();
        b.put(key, value, 0);
        self.write(b)
    }

    /// 带过期时间（Unix 毫秒）写入。
    pub fn put_with_expire(&self, key: &[u8], value: &[u8], expire: u64) -> Result<()> {
        let mut b = WriteBatch::new();
        b.put(key, value, expire);
        self.write(b)
    }

    pub fn delete(&self, key: &[u8]) -> Result<()> {
        let mut b = WriteBatch::new();
        b.delete(key);
        self.write(b)
    }

    /// 在写锁下执行“读-改-写”。闭包里通过 `Txn` 读到最新状态并累积写入；
    /// 闭包返回 Ok 后这些写入作为一个批次原子提交，返回 Err 则什么都不写。
    pub fn update<R>(&self, f: impl FnOnce(&mut Txn) -> Result<R>) -> Result<R> {
        let mut ws = lock(&self.inner.write);
        let (sv, seq) = self.inner.acquire();
        let mut txn = Txn { inner: &self.inner, sv, seq, now: self.inner.now(), batch: WriteBatch::new(), overlay: BTreeMap::new() };
        let r = f(&mut txn)?;
        let batch = std::mem::take(&mut txn.batch);
        drop(txn);
        if batch.is_empty() {
            return Ok(r);
        }
        let (wal, end) = self.inner.commit_locked(&mut ws, &batch)?;
        drop(ws);
        self.inner.wait_durable(&wal, end)?;
        Ok(r)
    }

    /// 遍历 [start, end) 的当前快照。
    pub fn iter(&self, start: &[u8], end: Option<&[u8]>) -> DbIter {
        self.snapshot().iter(start, end)
    }

    /// 把内存表刷成 SSTable 并等待完成。
    pub fn flush(&self) -> Result<()> {
        {
            let mut ws = lock(&self.inner.write);
            self.inner.make_room(&mut ws, true)?;
        }
        let mut st = lock(&self.inner.state);
        loop {
            if st.imm.is_none() {
                return Ok(());
            }
            if let Some(e) = &st.flush_error {
                return Err(e.clone());
            }
            if self.inner.shutdown.load(Ordering::Acquire) {
                return Err(Error::new("shutdown", "err.shutting_down", vec![]));
            }
            self.inner.cond.notify_all();
            st = self.inner.cond.wait_timeout(st, Duration::from_millis(50)).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    /// 清空整个数据库（FLUSHDB）。原子且崩溃安全：清单里记一条“清空”，旧文件随后删除。
    pub fn clear(&self) -> Result<()> {
        let inner = &self.inner;
        let mut ws = lock(&inner.write);
        if let Some(e) = inner.fatal_error() {
            return Err(e);
        }
        let mut st = lock(&inner.state);
        let number = inner.new_file_number();
        let wal = Arc::new(Wal::create(&inner.dir, number, inner.opts.faults.clone())?);
        let edit = VersionEdit {
            clear_all: true,
            log_number: Some(number),
            next_file: Some(inner.next_file.load(Ordering::SeqCst)),
            last_seq: Some(inner.visible_seq.load(Ordering::Acquire)),
            clock: Some(inner.now()),
            ..Default::default()
        };
        if let Err(e) = st.manifest.append(&edit) {
            let _ = std::fs::remove_file(wal.path());
            return Err(e);
        }
        for f in st.version.levels.iter().flatten() {
            f.table.mark_obsolete();
        }
        st.version = Arc::new(Version::empty());
        st.imm = None;
        st.epoch += 1;
        st.mem_wal_number = number;
        st.log_number = number;
        st.flushed_seq = inner.visible_seq.load(Ordering::Acquire);
        st.flush_error = None;
        st.compaction_error = None;
        st.compact_pointer = vec![Vec::new(); NUM_LEVELS];
        ws.mem = Arc::new(MemTable::new(number));
        ws.wal = wal;
        *lock(&inner.current_wal) = ws.wal.clone();
        inner.install_sv(&st, ws.mem.clone());
        inner.remove_old_wals(number);
        inner.cond.notify_all();
        Ok(())
    }

    /// 全量合并：把所有数据合并到同一层，彻底清除删除标记、过期的键和旧版本。
    pub fn compact_all(&self) -> Result<()> {
        self.flush()?;
        super::compaction::compact_everything(&self.inner)
    }

    /// 执行一轮后台合并应做的工作（测试里关闭后台线程时使用）。返回是否做了合并。
    pub fn compact_once(&self) -> Result<bool> {
        super::compaction::run_one(&self.inner)
    }

    pub fn stats(&self) -> DbStats {
        let inner = &self.inner;
        let (sv, seq) = inner.acquire();
        let c = &inner.counters;
        let (flush_error, compaction_error) = {
            let st = lock(&inner.state);
            (st.flush_error.clone(), st.compaction_error.clone())
        };
        let mut levels = Vec::new();
        for l in 0..NUM_LEVELS {
            levels.push(LevelStats {
                level: l,
                files: sv.version.levels[l].len(),
                bytes: sv.version.level_bytes(l),
                entries: sv.version.levels[l].iter().map(|f| f.entries).sum(),
                target_bytes: if l == 0 { 0 } else { inner.level_target(l) },
            });
        }
        let imm_bytes = sv.imm.as_ref().map(|m| m.approx_size()).unwrap_or(0);
        let imm_entries = sv.imm.as_ref().map(|m| m.entries()).unwrap_or(0);
        DbStats {
            sst_files: sv.version.total_files(),
            sst_bytes: sv.version.total_bytes(),
            sst_entries: sv.version.total_entries(),
            memtable_bytes: sv.mem.approx_size(),
            memtable_entries: sv.mem.entries(),
            imm_bytes,
            wal_bytes: lock(&inner.current_wal).size(),
            index_filter_bytes: sv.version.levels.iter().flatten().map(|f| f.table.memory_bytes()).sum(),
            cache_used: inner.cache.used_bytes(),
            cache_capacity: inner.cache.capacity(),
            cache_hits: inner.cache.hits.load(Ordering::Relaxed),
            cache_misses: inner.cache.misses.load(Ordering::Relaxed),
            cache_evictions: inner.cache.evictions.load(Ordering::Relaxed),
            last_seq: seq,
            flushes: c.flushes.load(Ordering::Relaxed),
            flush_bytes: c.flush_bytes.load(Ordering::Relaxed),
            compactions: c.compactions.load(Ordering::Relaxed),
            trivial_moves: c.trivial_moves.load(Ordering::Relaxed),
            compaction_bytes_in: c.compaction_bytes_in.load(Ordering::Relaxed),
            compaction_bytes_out: c.compaction_bytes_out.load(Ordering::Relaxed),
            compaction_dropped: c.compaction_dropped.load(Ordering::Relaxed),
            compaction_last_ms: c.compaction_last_ms.load(Ordering::Relaxed),
            compaction_total_ms: c.compaction_total_ms.load(Ordering::Relaxed),
            compaction_running: c.compaction_running.load(Ordering::Relaxed),
            stalls: c.stalls.load(Ordering::Relaxed),
            stall_ms: c.stall_ms.load(Ordering::Relaxed),
            wal_written_bytes: c.wal_bytes.load(Ordering::Relaxed),
            writes: c.writes.load(Ordering::Relaxed),
            disk_bytes: dir_size(&inner.dir),
            flush_error,
            compaction_error,
            fatal_error: inner.fatal_error(),
            approx_keys: sv.version.total_entries() + sv.mem.entries() as u64 + imm_entries as u64,
            levels,
        }
    }

    /// 停止后台线程并把 WAL 落盘。之后不能再使用这个句柄写入。
    pub fn close(&self) -> Result<()> {
        let inner = &self.inner;
        if inner.shutdown.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        {
            let _st = lock(&inner.state);
            inner.cond.notify_all();
        }
        for h in lock(&self.threads).drain(..) {
            let _ = h.join();
        }
        let ws = lock(&inner.write);
        let res = ws.wal.sync_all();
        let mut st = lock(&inner.state);
        // 记录时钟高水位（last_seq 不能动：它标记的是 WAL 第一条记录之前的位置）
        let edit = VersionEdit { clock: Some(inner.now()), next_file: Some(inner.next_file.load(Ordering::SeqCst)), ..Default::default() };
        let _ = st.manifest.append(&edit);
        res
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

impl DbInner {
    /// 清单太大时重写成一份快照并切换 CURRENT。调用方持有状态锁。
    pub(crate) fn maybe_rotate_manifest(&self, st: &mut State) {
        if st.manifest.size() < self.opts.manifest_rotate_bytes {
            return;
        }
        let number = self.new_file_number();
        let snapshot = VersionEdit {
            log_number: Some(st.log_number),
            next_file: Some(self.next_file.load(Ordering::SeqCst)),
            last_seq: Some(st.flushed_seq),
            clock: Some(self.now()),
            clear_all: true,
            deleted: Vec::new(),
            added: st.version.all_files().iter().map(|(l, f)| FileDesc::of(*l, f)).collect(),
        };
        match Manifest::create(&self.dir, number, &snapshot, self.opts.faults.clone()) {
            Ok(m) => {
                let old = st.manifest.path().to_path_buf();
                let sync_error = m.dir_sync_error.clone();
                st.manifest = m;
                match sync_error {
                    // CURRENT 的切换可能没有落盘：旧清单留着，数据库转为只读
                    Some(e) => {
                        self.set_fatal(&e);
                        self.report_bg("manifest", &e);
                    }
                    None => {
                        let _ = std::fs::remove_file(old);
                    }
                }
            }
            // 没切换成功：继续用旧清单，下次再试
            Err(e) => self.report_bg("manifest", &e),
        }
    }

    pub(crate) fn remove_old_wals(&self, keep_from: u64) {
        if let Ok(names) = list_dir(&self.dir) {
            for n in names {
                if let FileKind::Wal(x) = classify(&n) {
                    if x < keep_from {
                        let _ = std::fs::remove_file(self.dir.join(&n));
                    }
                }
            }
        }
    }
}

/// `Interval` 策略的后台 fsync 线程。
fn sync_loop(inner: Arc<DbInner>, ms: u64) {
    let step = Duration::from_millis(ms.min(50));
    let mut elapsed = Duration::ZERO;
    while !inner.shutdown.load(Ordering::Acquire) {
        std::thread::sleep(step);
        elapsed += step;
        if elapsed < Duration::from_millis(ms) {
            continue;
        }
        elapsed = Duration::ZERO;
        let wal = lock(&inner.current_wal).clone();
        if wal.dirty() {
            if let Err(e) = wal.sync_all() {
                inner.set_fatal(&e);
                inner.report_bg("wal-sync", &e);
            }
        }
    }
}
