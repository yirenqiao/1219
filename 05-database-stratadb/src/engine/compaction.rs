//! 刷盘与合并：把内存表写成 L0 文件，以及后台的分层合并。

use super::cache::BlockCache;
use super::db::{lock, DbInner, Options, State};
use super::format::{decode_value, make_ikey, split_ikey, KIND_DEL, KIND_PUT};
use super::iter::{InternalIter, LevelIter, MemIter, MergingIter};
use super::memtable::MemTable;
use super::sstable::{sst_name, BuiltTable, Table, TableBuilder, TableIter};
use super::version::{FileDesc, FileMeta, Version, VersionEdit, NUM_LEVELS};
use crate::i18n::{Error, Result};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 合并流的参数。
pub(crate) struct StreamParams<'a> {
    pub dir: &'a Path,
    pub opts: &'a Options,
    /// 序列号 <= 它的旧版本，只要被更新的版本遮住就可以丢弃。
    pub smallest_snapshot: u64,
    pub now: u64,
    /// 更深的层里是否可能还有这个用户键（有的话删除标记不能丢）。
    pub may_exist_below: &'a dyn Fn(&[u8]) -> bool,
    /// 输出文件的目标大小；0 表示不切分。
    pub target_file_size: u64,
}

/// 把一个内部迭代器的内容写成若干 SSTable，同时丢弃不再需要的记录。
/// `alloc` 用来分配新文件编号。返回 (文件编号, 摘要) 列表和被丢弃的记录数。
pub(crate) fn write_stream(p: &StreamParams, iter: &mut dyn InternalIter, alloc: &mut dyn FnMut() -> u64) -> Result<(Vec<(u64, BuiltTable)>, u64)> {
    let mut outputs: Vec<(u64, BuiltTable)> = Vec::new();
    let mut current: Option<(u64, TableBuilder)> = None;
    let mut dropped = 0u64;
    let res = (|| -> Result<()> {
        let mut last_user: Option<Vec<u8>> = None;
        // 同一个用户键里上一条（更新的）记录的序列号；None 表示当前记录是该键最新的版本
        let mut newer_seq: Option<u64> = None;
        let mut out_last_user: Vec<u8> = Vec::new();
        while iter.valid() {
            let (user, seq, kind) = split_ikey(iter.key());
            if last_user.as_deref() != Some(user) {
                last_user = Some(user.to_vec());
                newer_seq = None;
            }
            let mut keep = true;
            let mut as_tombstone = false;
            if newer_seq.map(|s| s <= p.smallest_snapshot).unwrap_or(false) {
                keep = false; // 被一个所有读者都能看到的更新版本遮住
            } else {
                let expired = kind == KIND_PUT && {
                    let (expire, _) =
                        decode_value(iter.value()).ok_or_else(|| Error::corruption("err.corrupt.sst_content", vec![("file", "?".to_string()), ("detail", "value encoding".to_string())]))?;
                    expire != 0 && expire <= p.now
                };
                if kind == KIND_DEL || expired {
                    if seq <= p.smallest_snapshot && !(p.may_exist_below)(user) {
                        keep = false; // 下面没有需要它遮住的旧数据了
                    } else if expired {
                        as_tombstone = true; // 过期的值不再占空间，但仍要遮住更深层的旧版本
                    }
                }
            }
            newer_seq = Some(seq);
            if keep {
                // 只在用户键的边界切换输出文件：同一个键的所有版本必须在同一个文件里
                if p.target_file_size > 0 && out_last_user.as_slice() != user {
                    if let Some((_, b)) = &current {
                        if b.estimated_size() >= p.target_file_size {
                            if let Some((id, b)) = current.take() {
                                outputs.push((id, b.finish()?));
                            }
                        }
                    }
                }
                if current.is_none() {
                    let id = alloc();
                    let b = TableBuilder::create(&p.dir.join(sst_name(id)), p.opts.block_size, p.opts.bloom_bits_per_key, p.opts.faults.clone())?;
                    current = Some((id, b));
                }
                if let Some((_, b)) = &mut current {
                    if as_tombstone {
                        b.add(&make_ikey(user, seq, KIND_DEL), &[])?;
                    } else {
                        b.add(iter.key(), iter.value())?;
                    }
                }
                if out_last_user.as_slice() != user {
                    out_last_user.clear();
                    out_last_user.extend_from_slice(user);
                }
            } else {
                dropped += 1;
            }
            iter.next()?;
        }
        if let Some((id, b)) = current.take() {
            outputs.push((id, b.finish()?));
        }
        // 目录项落盘之后，清单才可以引用这些文件
        super::env::sync_dir(p.dir).map_err(|e| Error::io(p.dir.display(), e))
    })();
    match res {
        Ok(()) => Ok((outputs, dropped)),
        Err(e) => {
            if let Some((_, b)) = current.take() {
                b.abandon();
            }
            for (id, _) in &outputs {
                let _ = std::fs::remove_file(p.dir.join(sst_name(*id)));
            }
            Err(e)
        }
    }
}

fn open_output(dir: &Path, cache: &Arc<BlockCache>, id: u64, built: &BuiltTable) -> Result<Arc<FileMeta>> {
    let table = Table::open(&dir.join(sst_name(id)), id, Some(cache.clone()))?;
    Ok(Arc::new(FileMeta {
        id,
        size: built.size,
        entries: built.entries,
        smallest: built.smallest.clone(),
        largest: built.largest.clone(),
        min_seq: built.min_seq,
        max_seq: built.max_seq,
        table: Arc::new(table),
    }))
}

/// 把一张内存表写成一个 L0 文件。内存表为空（或全部记录都可丢弃）时返回 None。
pub(crate) fn write_memtable(dir: &Path, opts: &Options, cache: &Arc<BlockCache>, mem: &Arc<MemTable>, id: u64, smallest_snapshot: u64, now: u64) -> Result<Option<Arc<FileMeta>>> {
    let mut it = MemIter::new(mem.clone());
    it.seek_to_first()?;
    let params = StreamParams { dir, opts, smallest_snapshot, now, may_exist_below: &|_| true, target_file_size: 0 };
    let mut used = false;
    let (outputs, _) = write_stream(&params, &mut it, &mut || {
        used = true;
        id
    })?;
    match outputs.into_iter().next() {
        Some((id, built)) => match open_output(dir, cache, id, &built) {
            Ok(f) => Ok(Some(f)),
            Err(e) => {
                let _ = std::fs::remove_file(dir.join(sst_name(id)));
                Err(e)
            }
        },
        None => Ok(None),
    }
}

/// 刷盘线程：发现冻结的内存表就把它写成 L0 文件并登记到清单。
pub(crate) fn flush_loop(inner: Arc<DbInner>) {
    let mut backoff = false;
    loop {
        let (imm, epoch) = {
            let mut st = lock(&inner.state);
            loop {
                if inner.shutdown.load(Ordering::Acquire) {
                    return;
                }
                if !backoff {
                    if let Some(imm) = &st.imm {
                        break (imm.clone(), st.epoch);
                    }
                }
                let wait = if backoff { 1000 } else { 200 };
                st = inner.cond.wait_timeout(st, Duration::from_millis(wait)).unwrap_or_else(|e| e.into_inner()).0;
                backoff = false;
            }
        };
        let id = inner.new_file_number();
        let snapshot = inner.visible_seq.load(Ordering::Acquire);
        let result = write_memtable(&inner.dir, &inner.opts, &inner.cache, &imm, id, snapshot, inner.now());
        let mut st = lock(&inner.state);
        if st.epoch != epoch {
            // 期间执行过 FLUSHDB：这张内存表已经作废
            if let Ok(Some(f)) = result {
                f.table.mark_obsolete();
            }
            continue;
        }
        let installed = result.and_then(|file| {
            let edit = VersionEdit {
                log_number: Some(st.mem_wal_number),
                next_file: Some(inner.next_file.load(Ordering::SeqCst)),
                last_seq: Some(imm.max_seq()),
                clock: Some(inner.now()),
                added: file.iter().map(|f| FileDesc::of(0, f)).collect(),
                ..Default::default()
            };
            if let Err(e) = st.manifest.append(&edit) {
                if let Some(f) = &file {
                    f.table.mark_obsolete();
                }
                return Err(e);
            }
            let new_files: Vec<(usize, Arc<FileMeta>)> = file.into_iter().map(|f| (0, f)).collect();
            if let Some((_, f)) = new_files.first() {
                inner.counters.flush_bytes.fetch_add(f.size, Ordering::Relaxed);
            }
            st.version = Arc::new(st.version.apply(&edit, &new_files));
            st.imm = None;
            st.flush_error = None;
            st.log_number = st.mem_wal_number;
            st.flushed_seq = st.flushed_seq.max(imm.max_seq());
            inner.maybe_rotate_manifest(&mut st);
            Ok(())
        });
        match installed {
            Ok(()) => {
                inner.counters.flushes.fetch_add(1, Ordering::Relaxed);
                inner.install_sv(&st, inner.current_mem());
                let keep = st.mem_wal_number;
                inner.cond.notify_all();
                drop(st);
                inner.remove_old_wals(keep);
            }
            Err(e) => {
                st.flush_error = Some(e.clone());
                inner.cond.notify_all();
                drop(st);
                inner.report_bg("flush", &e);
                backoff = true;
            }
        }
    }
}

/// 一次合并任务。
pub(crate) struct Job {
    /// (层, 文件)
    pub inputs: Vec<(usize, Arc<FileMeta>)>,
    pub output_level: usize,
    pub epoch: u64,
    pub base: Arc<Version>,
    /// 只是把一个文件原样移到下一层。
    pub trivial: bool,
}

fn user_range(files: &[Arc<FileMeta>]) -> (Vec<u8>, Vec<u8>) {
    let lo = files.iter().map(|f| f.smallest_user()).min().unwrap_or(&[]).to_vec();
    let hi = files.iter().map(|f| f.largest_user()).max().unwrap_or(&[]).to_vec();
    (lo, hi)
}

/// 挑选最需要合并的一层。没有需要合并的返回 None。
pub(crate) fn pick(inner: &DbInner, st: &mut State) -> Option<Job> {
    let v = st.version.clone();
    let mut best: Option<(f64, usize)> = None;
    let l0_score = v.levels[0].len() as f64 / inner.opts.l0_compaction_trigger.max(1) as f64;
    if l0_score >= 1.0 {
        best = Some((l0_score, 0));
    }
    for level in 1..NUM_LEVELS - 1 {
        let score = v.level_bytes(level) as f64 / inner.level_target(level) as f64;
        if score >= 1.0 && best.map(|(s, _)| score > s).unwrap_or(true) {
            best = Some((score, level));
        }
    }
    let (_, level) = best?;
    let mut inputs: Vec<(usize, Arc<FileMeta>)> = Vec::new();
    let from: Vec<Arc<FileMeta>> = if level == 0 {
        v.levels[0].clone()
    } else {
        // 轮转：从上次合并结束的位置之后挑一个文件
        let ptr = &st.compact_pointer[level];
        let f = v.levels[level].iter().find(|f| ptr.is_empty() || f.largest_user() > ptr.as_slice()).or(v.levels[level].first())?.clone();
        st.compact_pointer[level] = f.largest_user().to_vec();
        vec![f]
    };
    let (lo, hi) = user_range(&from);
    let overlap = v.overlapping(level + 1, &lo, &hi);
    let trivial = level > 0 && overlap.is_empty() && from.len() == 1;
    for f in from {
        inputs.push((level, f));
    }
    for f in overlap {
        inputs.push((level + 1, f));
    }
    Some(Job { inputs, output_level: level + 1, epoch: st.epoch, base: v, trivial })
}

/// 执行合并（不持有任何锁），返回新生成的文件。
fn execute(inner: &DbInner, job: &Job) -> Result<Vec<Arc<FileMeta>>> {
    let mut children: Vec<Box<dyn InternalIter>> = Vec::new();
    let mut by_level: Vec<Vec<Arc<FileMeta>>> = (0..NUM_LEVELS).map(|_| Vec::new()).collect();
    for (l, f) in &job.inputs {
        by_level[*l].push(f.clone());
    }
    for (l, files) in by_level.iter_mut().enumerate() {
        if files.is_empty() {
            continue;
        }
        if l == 0 {
            for f in files.iter() {
                children.push(Box::new(TableIter::new(f.table.clone(), false)));
            }
        } else {
            files.sort_by(|a, b| super::format::cmp_ikey(&a.smallest, &b.smallest));
            children.push(Box::new(LevelIter::new(files.iter().map(|f| (f.largest.clone(), f.table.clone())).collect(), false)));
        }
    }
    let mut merged = MergingIter::new(children);
    merged.seek_to_first()?;
    let base = job.base.clone();
    let out_level = job.output_level;
    // 只有比输出层更深的层才可能藏着同一个键更旧的版本：
    // 输入层里同一个键不会跨文件，输出层里与输入范围相交的文件也全部是输入。
    let may_exist_below = move |user: &[u8]| -> bool { base.key_may_exist_below(out_level, user) };
    let params = StreamParams {
        dir: &inner.dir,
        opts: &inner.opts,
        smallest_snapshot: inner.visible_seq.load(Ordering::Acquire),
        now: inner.now(),
        may_exist_below: &may_exist_below,
        target_file_size: inner.opts.target_file_size.max(1),
    };
    let (outputs, dropped) = write_stream(&params, &mut merged, &mut || inner.new_file_number())?;
    inner.counters.compaction_dropped.fetch_add(dropped, Ordering::Relaxed);
    let mut files = Vec::new();
    for (id, built) in &outputs {
        match open_output(&inner.dir, &inner.cache, *id, built) {
            Ok(f) => files.push(f),
            Err(e) => {
                for (id, _) in &outputs {
                    let _ = std::fs::remove_file(inner.dir.join(sst_name(*id)));
                }
                return Err(e);
            }
        }
    }
    Ok(files)
}

/// 执行一个任务并把结果登记到清单。调用方持有 `compaction_lock`。
fn run_job(inner: &DbInner, job: Job) -> Result<()> {
    let started = Instant::now();
    inner.counters.compaction_running.store(true, Ordering::Relaxed);
    let result = if job.trivial { Ok(Vec::new()) } else { execute(inner, &job) };
    inner.counters.compaction_running.store(false, Ordering::Relaxed);
    let outputs = result?;
    let discard = |outputs: &[Arc<FileMeta>]| {
        for f in outputs {
            f.table.mark_obsolete();
        }
    };

    let mut st = lock(&inner.state);
    if st.epoch != job.epoch {
        discard(&outputs);
        return Ok(());
    }
    let mut edit = VersionEdit { next_file: Some(inner.next_file.load(Ordering::SeqCst)), clock: Some(inner.now()), ..Default::default() };
    let new_files: Vec<(usize, Arc<FileMeta>)> = if job.trivial {
        let (l, f) = &job.inputs[0];
        edit.deleted.push((*l, f.id));
        edit.added.push(FileDesc::of(job.output_level, f));
        vec![(job.output_level, f.clone())]
    } else {
        for (l, f) in &job.inputs {
            edit.deleted.push((*l, f.id));
        }
        for f in &outputs {
            edit.added.push(FileDesc::of(job.output_level, f));
        }
        outputs.iter().map(|f| (job.output_level, f.clone())).collect()
    };
    let next = st.version.apply(&edit, &new_files);
    if let Err(detail) = next.check_invariants() {
        // 不变量被破坏说明有程序错误：宁可放弃这次合并，也不能登记一个错误的版本
        discard(&outputs);
        return Err(Error::new("internal", "err.internal", vec![("detail", detail)]));
    }
    if let Err(e) = st.manifest.append(&edit) {
        discard(&outputs);
        return Err(e);
    }
    st.version = Arc::new(next);
    if job.trivial {
        inner.counters.trivial_moves.fetch_add(1, Ordering::Relaxed);
    } else {
        for (_, f) in &job.inputs {
            f.table.mark_obsolete();
        }
        let c = &inner.counters;
        c.compactions.fetch_add(1, Ordering::Relaxed);
        c.compaction_bytes_in.fetch_add(job.inputs.iter().map(|(_, f)| f.size).sum(), Ordering::Relaxed);
        c.compaction_bytes_out.fetch_add(outputs.iter().map(|f| f.size).sum(), Ordering::Relaxed);
        let ms = started.elapsed().as_millis() as u64;
        c.compaction_last_ms.store(ms, Ordering::Relaxed);
        c.compaction_total_ms.fetch_add(ms, Ordering::Relaxed);
    }
    st.compaction_error = None;
    inner.maybe_rotate_manifest(&mut st);
    inner.install_sv(&st, inner.current_mem());
    inner.cond.notify_all();
    Ok(())
}

/// 挑选并执行一次合并。返回是否有工作可做。
pub(crate) fn run_one(inner: &DbInner) -> Result<bool> {
    let _g = lock(&inner.compaction_lock);
    let job = {
        let mut st = lock(&inner.state);
        pick(inner, &mut st)
    };
    match job {
        Some(job) => {
            run_job(inner, job)?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 合并线程。
pub(crate) fn compaction_loop(inner: Arc<DbInner>) {
    loop {
        if inner.shutdown.load(Ordering::Acquire) {
            return;
        }
        match run_one(&inner) {
            Ok(true) => continue,
            Ok(false) => {
                let st = lock(&inner.state);
                if inner.shutdown.load(Ordering::Acquire) {
                    return;
                }
                let _ = inner.cond.wait_timeout(st, Duration::from_millis(500));
            }
            Err(e) => {
                {
                    let mut st = lock(&inner.state);
                    st.compaction_error = Some(e.clone());
                    inner.cond.notify_all();
                }
                inner.report_bg("compaction", &e);
                // 出错后退避，避免在磁盘写满时空转
                for _ in 0..20 {
                    if inner.shutdown.load(Ordering::Acquire) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
}

/// 全量合并：所有文件合并到最深的非空层（至少 L1）。
pub(crate) fn compact_everything(inner: &DbInner) -> Result<()> {
    let _g = lock(&inner.compaction_lock);
    let job = {
        let st = lock(&inner.state);
        let v = st.version.clone();
        let inputs = v.all_files();
        if inputs.is_empty() {
            return Ok(());
        }
        let deepest = (0..NUM_LEVELS).rev().find(|l| !v.levels[*l].is_empty()).unwrap_or(0).max(1);
        Job { inputs, output_level: deepest, epoch: st.epoch, base: v, trivial: false }
    };
    run_job(inner, job)
}
