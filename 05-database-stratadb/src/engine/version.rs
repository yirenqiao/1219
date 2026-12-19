//! 版本管理：每一层有哪些文件（Version），以及记录变更的清单文件（MANIFEST）。
//!
//! MANIFEST 是一个追加写的记录日志，每条记录是一个 VersionEdit；
//! CURRENT 文件保存当前 MANIFEST 的文件名，通过“写临时文件再改名”原子切换。

use super::env::{self, Faults};
use super::format::{cmp_ikey, user_key, TRAILER};
use super::logfile::{read_log, LogWriter, TailMode};
use super::sstable::{sst_name, Table};
use crate::i18n::{Error, Result};
use crate::util::codec::{put_len_prefixed, put_varint, Reader};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const NUM_LEVELS: usize = 7;
pub const MANIFEST_MAGIC: &[u8; 8] = b"STRATMAN";

pub fn manifest_name(number: u64) -> String {
    format!("MANIFEST-{:06}", number)
}

/// 一个存活的 SSTable 及其元数据。
pub struct FileMeta {
    pub id: u64,
    pub size: u64,
    pub entries: u64,
    pub smallest: Vec<u8>,
    pub largest: Vec<u8>,
    pub min_seq: u64,
    pub max_seq: u64,
    pub table: Arc<Table>,
}

impl FileMeta {
    pub fn smallest_user(&self) -> &[u8] {
        user_key(&self.smallest)
    }
    pub fn largest_user(&self) -> &[u8] {
        user_key(&self.largest)
    }
    /// 用户键范围是否与 [lo, hi] 相交。
    pub fn overlaps(&self, lo: &[u8], hi: &[u8]) -> bool {
        self.largest_user() >= lo && self.smallest_user() <= hi
    }
}

/// 某一时刻各层的文件集合。不可变；变更会生成新的 Version。
#[derive(Default)]
pub struct Version {
    /// L0 按 max_seq 从新到旧；其余各层按键范围升序且互不重叠。
    pub levels: Vec<Vec<Arc<FileMeta>>>,
}

impl Version {
    pub fn empty() -> Version {
        Version { levels: (0..NUM_LEVELS).map(|_| Vec::new()).collect() }
    }

    pub fn level_bytes(&self, level: usize) -> u64 {
        self.levels[level].iter().map(|f| f.size).sum()
    }

    pub fn total_files(&self) -> usize {
        self.levels.iter().map(|l| l.len()).sum()
    }

    pub fn total_bytes(&self) -> u64 {
        (0..NUM_LEVELS).map(|l| self.level_bytes(l)).sum()
    }

    pub fn total_entries(&self) -> u64 {
        self.levels.iter().flatten().map(|f| f.entries).sum()
    }

    pub fn all_files(&self) -> Vec<(usize, Arc<FileMeta>)> {
        let mut v = Vec::new();
        for (l, files) in self.levels.iter().enumerate() {
            for f in files {
                v.push((l, f.clone()));
            }
        }
        v
    }

    /// L1 及以下：包含用户键 `user` 的那个文件（至多一个）。
    pub fn find_in_level(&self, level: usize, user: &[u8]) -> Option<&Arc<FileMeta>> {
        let files = &self.levels[level];
        let idx = files.partition_point(|f| f.largest_user() < user);
        files.get(idx).filter(|f| f.smallest_user() <= user)
    }

    /// 某一层里与用户键范围 [lo, hi] 相交的文件。
    pub fn overlapping(&self, level: usize, lo: &[u8], hi: &[u8]) -> Vec<Arc<FileMeta>> {
        self.levels[level].iter().filter(|f| f.overlaps(lo, hi)).cloned().collect()
    }

    /// 比 `level` 更深的层里是否可能存在用户键 `user`。
    pub fn key_may_exist_below(&self, level: usize, user: &[u8]) -> bool {
        (level + 1..NUM_LEVELS).any(|l| self.find_in_level(l, user).is_some())
    }

    /// 应用一次变更，得到新的 Version。
    pub fn apply(&self, edit: &VersionEdit, new_files: &[(usize, Arc<FileMeta>)]) -> Version {
        let mut levels: Vec<Vec<Arc<FileMeta>>> = if edit.clear_all { Version::empty().levels } else { self.levels.clone() };
        for (level, id) in &edit.deleted {
            levels[*level].retain(|f| f.id != *id);
        }
        for (level, f) in new_files {
            levels[*level].push(f.clone());
        }
        levels[0].sort_by(|a, b| b.max_seq.cmp(&a.max_seq).then(b.id.cmp(&a.id)));
        for l in levels.iter_mut().skip(1) {
            l.sort_by(|a, b| cmp_ikey(&a.smallest, &b.smallest));
        }
        Version { levels }
    }

    /// 检查不变量：L1+ 层内文件互不重叠且有序。
    pub fn check_invariants(&self) -> std::result::Result<(), String> {
        for (l, files) in self.levels.iter().enumerate().skip(1) {
            for w in files.windows(2) {
                if w[0].largest_user() >= w[1].smallest_user() {
                    return Err(format!("L{} files {} and {} overlap", l, w[0].id, w[1].id));
                }
            }
        }
        for f in self.levels.iter().flatten() {
            if cmp_ikey(&f.smallest, &f.largest) == Ordering::Greater {
                return Err(format!("file {} has inverted key range", f.id));
            }
        }
        Ok(())
    }
}

/// 清单里描述一个文件的记录。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileDesc {
    pub level: usize,
    pub id: u64,
    pub size: u64,
    pub entries: u64,
    pub min_seq: u64,
    pub max_seq: u64,
    pub smallest: Vec<u8>,
    pub largest: Vec<u8>,
}

impl FileDesc {
    pub fn of(level: usize, f: &FileMeta) -> FileDesc {
        FileDesc { level, id: f.id, size: f.size, entries: f.entries, min_seq: f.min_seq, max_seq: f.max_seq, smallest: f.smallest.clone(), largest: f.largest.clone() }
    }
}

/// 对版本的一次增量修改。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VersionEdit {
    /// 编号小于它的 WAL 已经不再需要。
    pub log_number: Option<u64>,
    pub next_file: Option<u64>,
    pub last_seq: Option<u64>,
    /// 时钟高水位（Unix 毫秒）：保证重启后时间不倒退、过期的键不会“复活”。
    pub clock: Option<u64>,
    /// 先清空所有文件（FLUSHDB 与清单快照使用）。
    pub clear_all: bool,
    pub deleted: Vec<(usize, u64)>,
    pub added: Vec<FileDesc>,
}

const TAG_LOG: u8 = 1;
const TAG_NEXT: u8 = 2;
const TAG_SEQ: u8 = 3;
const TAG_CLOCK: u8 = 4;
const TAG_DEL: u8 = 5;
const TAG_ADD: u8 = 6;
const TAG_CLEAR: u8 = 7;

impl VersionEdit {
    pub fn encode(&self) -> Vec<u8> {
        let mut o = Vec::new();
        if self.clear_all {
            o.push(TAG_CLEAR);
        }
        if let Some(v) = self.log_number {
            o.push(TAG_LOG);
            put_varint(&mut o, v);
        }
        if let Some(v) = self.next_file {
            o.push(TAG_NEXT);
            put_varint(&mut o, v);
        }
        if let Some(v) = self.last_seq {
            o.push(TAG_SEQ);
            put_varint(&mut o, v);
        }
        if let Some(v) = self.clock {
            o.push(TAG_CLOCK);
            put_varint(&mut o, v);
        }
        for (l, id) in &self.deleted {
            o.push(TAG_DEL);
            put_varint(&mut o, *l as u64);
            put_varint(&mut o, *id);
        }
        for f in &self.added {
            o.push(TAG_ADD);
            put_varint(&mut o, f.level as u64);
            put_varint(&mut o, f.id);
            put_varint(&mut o, f.size);
            put_varint(&mut o, f.entries);
            put_varint(&mut o, f.min_seq);
            put_varint(&mut o, f.max_seq);
            put_len_prefixed(&mut o, &f.smallest);
            put_len_prefixed(&mut o, &f.largest);
        }
        o
    }

    pub fn decode(buf: &[u8]) -> Option<VersionEdit> {
        let mut r = Reader::new(buf);
        let mut e = VersionEdit::default();
        let level = |v: u64| if (v as usize) < NUM_LEVELS { Some(v as usize) } else { None };
        while !r.is_empty() {
            match r.u8()? {
                TAG_CLEAR => e.clear_all = true,
                TAG_LOG => e.log_number = Some(r.varint()?),
                TAG_NEXT => e.next_file = Some(r.varint()?),
                TAG_SEQ => e.last_seq = Some(r.varint()?),
                TAG_CLOCK => e.clock = Some(r.varint()?),
                TAG_DEL => {
                    let l = level(r.varint()?)?;
                    e.deleted.push((l, r.varint()?));
                }
                TAG_ADD => {
                    let l = level(r.varint()?)?;
                    let id = r.varint()?;
                    let size = r.varint()?;
                    let entries = r.varint()?;
                    let min_seq = r.varint()?;
                    let max_seq = r.varint()?;
                    let smallest = r.len_prefixed()?.to_vec();
                    let largest = r.len_prefixed()?.to_vec();
                    if smallest.len() < TRAILER || largest.len() < TRAILER || cmp_ikey(&smallest, &largest) == Ordering::Greater {
                        return None;
                    }
                    e.added.push(FileDesc { level: l, id, size, entries, min_seq, max_seq, smallest, largest });
                }
                _ => return None,
            }
        }
        Some(e)
    }
}

/// 回放清单得到的状态。
#[derive(Debug, Default)]
pub struct ManifestState {
    pub files: Vec<FileDesc>,
    pub log_number: u64,
    pub next_file: u64,
    pub last_seq: u64,
    pub clock: u64,
    pub manifest_number: u64,
    pub edits: usize,
}

/// 读取 CURRENT 指向的清单文件名。目录里没有 CURRENT 时返回 None（新库）。
pub fn read_current(dir: &Path) -> Result<Option<String>> {
    let p = dir.join("CURRENT");
    let raw = match std::fs::read(&p) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::io(p.display(), e)),
    };
    let bad = || Error::corruption("err.corrupt.current", vec![("file", "CURRENT".to_string())]);
    let txt = std::str::from_utf8(&raw).map_err(|_| bad())?;
    let name = txt.strip_suffix('\n').ok_or_else(bad)?;
    let num = name.strip_prefix("MANIFEST-").ok_or_else(bad)?;
    if !(6..=19).contains(&num.len()) || !num.bytes().all(|b| b.is_ascii_digit()) || num.parse::<u64>().is_err() {
        return Err(bad());
    }
    Ok(Some(name.to_string()))
}

/// 回放清单。清单里只允许最后一条记录写了一半（崩溃时正在追加）；其他异常一律报损坏。
pub fn load_manifest(dir: &Path) -> Result<Option<ManifestState>> {
    let name = match read_current(dir)? {
        Some(n) => n,
        None => return Ok(None),
    };
    let path = dir.join(&name);
    if !path.exists() {
        return Err(Error::corruption("err.corrupt.missing_file", vec![("file", name)]));
    }
    let log = read_log(&path, MANIFEST_MAGIC, TailMode::TornTail)?;
    let bad = |detail: &str| Error::corruption("err.corrupt.manifest", vec![("file", name.clone()), ("detail", detail.to_string())]);
    let mut st = ManifestState { manifest_number: name[9..].parse().unwrap_or(0), ..Default::default() };
    if log.records.is_empty() {
        // 切换 CURRENT 之前清单必然已经写入了完整快照
        return Err(bad("no records"));
    }
    let mut files: std::collections::BTreeMap<u64, FileDesc> = std::collections::BTreeMap::new();
    for r in &log.records {
        let edit = VersionEdit::decode(&log.data[r.clone()]).ok_or_else(|| bad("undecodable edit"))?;
        st.edits += 1;
        if edit.clear_all {
            files.clear();
        }
        for (level, id) in &edit.deleted {
            match files.remove(id) {
                Some(f) if f.level == *level => {}
                _ => return Err(bad("delete of unknown file")),
            }
        }
        for f in edit.added {
            if files.insert(f.id, f).is_some() {
                return Err(bad("duplicate file id"));
            }
        }
        if let Some(v) = edit.log_number {
            st.log_number = v;
        }
        if let Some(v) = edit.next_file {
            st.next_file = st.next_file.max(v);
        }
        if let Some(v) = edit.last_seq {
            st.last_seq = st.last_seq.max(v);
        }
        if let Some(v) = edit.clock {
            st.clock = st.clock.max(v);
        }
    }
    st.files = files.into_values().collect();
    for f in &st.files {
        if f.id >= st.next_file {
            return Err(bad("file id beyond next_file"));
        }
    }
    Ok(Some(st))
}

/// 清单写入器。
pub struct Manifest {
    writer: LogWriter,
    pub number: u64,
    path: PathBuf,
    /// 切换 CURRENT 之后目录 fsync 失败（见 `create`）。
    pub dir_sync_error: Option<Error>,
}

impl Manifest {
    /// 新建清单文件并写入一份完整快照，然后把 CURRENT 原子地指向它。
    ///
    /// 改名（切换 CURRENT）之前的任何失败都会清理干净并返回 Err，磁盘上仍是旧清单。
    /// 改名成功但目录 fsync 失败时返回 Ok，并把错误放在 `dir_sync_error` 里：
    /// 此时 CURRENT 已经指向新清单，调用方必须改用新清单（旧清单不能删），并把这个错误当作严重故障处理。
    pub fn create(dir: &Path, number: u64, snapshot: &VersionEdit, faults: Option<Arc<Faults>>) -> Result<Manifest> {
        let path = dir.join(manifest_name(number));
        let current = dir.join("CURRENT");
        let tmp = dir.join("CURRENT.tmp");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&tmp);
        let mut writer = LogWriter::create(&path, MANIFEST_MAGIC, faults.clone())?;
        let prepared = writer.append(&snapshot.encode()).and_then(|_| writer.sync()).and_then(|_| {
            let mut f = env::WFile::create(&tmp, faults).map_err(|e| Error::io(tmp.display(), e))?;
            f.write_all(format!("{}\n", manifest_name(number)).as_bytes()).and_then(|_| f.sync()).map_err(|e| Error::io(tmp.display(), e))?;
            // 清单文件本身的目录项先落盘，再切换 CURRENT
            env::sync_dir(dir).map_err(|e| Error::io(dir.display(), e))?;
            std::fs::rename(&tmp, &current).map_err(|e| Error::io(current.display(), e))
        });
        if let Err(e) = prepared {
            let _ = std::fs::remove_file(&tmp);
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        let dir_sync_error = env::sync_dir(dir).err().map(|e| Error::io(dir.display(), e));
        Ok(Manifest { writer, number, path, dir_sync_error })
    }

    /// 追加一条变更并 fsync。返回后变更即持久。
    pub fn append(&mut self, edit: &VersionEdit) -> Result<()> {
        self.writer.append(&edit.encode())?;
        self.writer.sync()
    }

    pub fn size(&self) -> u64 {
        self.writer.len()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// 按清单记录打开一个表文件，并核对大小与记录数。
pub fn open_file(dir: &Path, d: &FileDesc, cache: Option<Arc<super::cache::BlockCache>>) -> Result<Arc<FileMeta>> {
    let path = dir.join(sst_name(d.id));
    let table = Table::open(&path, d.id, cache)?;
    if table.size != d.size {
        return Err(Error::corruption("err.corrupt.size_mismatch", vec![("file", sst_name(d.id)), ("expected", d.size.to_string()), ("actual", table.size.to_string())]));
    }
    if table.entries != d.entries {
        return Err(Error::corruption("err.corrupt.sst_content", vec![("file", sst_name(d.id)), ("detail", "entry count differs from manifest".to_string())]));
    }
    Ok(Arc::new(FileMeta { id: d.id, size: d.size, entries: d.entries, smallest: d.smallest.clone(), largest: d.largest.clone(), min_seq: d.min_seq, max_seq: d.max_seq, table: Arc::new(table) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::format::{make_ikey, KIND_PUT};
    use crate::engine::testutil::TempDir;
    use crate::util::rng::Rng;

    fn desc(level: usize, id: u64, lo: &str, hi: &str) -> FileDesc {
        FileDesc { level, id, size: 1000 + id, entries: 10 * id, min_seq: id, max_seq: id + 5, smallest: make_ikey(lo.as_bytes(), 9, KIND_PUT), largest: make_ikey(hi.as_bytes(), 3, KIND_PUT) }
    }

    #[test]
    fn edit_roundtrip_and_garbage() {
        let e = VersionEdit {
            log_number: Some(7),
            next_file: Some(12),
            last_seq: Some(99999),
            clock: Some(1_700_000_000_000),
            clear_all: true,
            deleted: vec![(0, 3), (2, 4)],
            added: vec![desc(1, 5, "a", "m"), desc(6, 6, "n", "z")],
        };
        let enc = e.encode();
        assert_eq!(VersionEdit::decode(&enc), Some(e));
        assert_eq!(VersionEdit::decode(&[]), Some(VersionEdit::default()));
        for cut in 1..enc.len() {
            // 截断后要么解码失败，要么（恰好在字段边界）得到一个前缀；不能 panic
            let _ = VersionEdit::decode(&enc[..cut]);
        }
        let mut rng = Rng::new(1);
        for _ in 0..20_000 {
            let n = rng.below(80) as usize;
            let _ = VersionEdit::decode(&rng.bytes(n));
        }
        // 层号越界
        let mut bad = vec![TAG_DEL];
        put_varint(&mut bad, 7);
        put_varint(&mut bad, 1);
        assert_eq!(VersionEdit::decode(&bad), None);
    }

    #[test]
    fn manifest_replay() {
        let d = TempDir::new("manifest");
        assert!(load_manifest(d.path()).unwrap().is_none());
        let snap = VersionEdit { log_number: Some(2), next_file: Some(10), last_seq: Some(50), clear_all: true, added: vec![desc(0, 3, "a", "c")], ..Default::default() };
        let mut m = Manifest::create(d.path(), 1, &snap, None).unwrap();
        m.append(&VersionEdit { added: vec![desc(1, 4, "d", "f")], deleted: vec![(0, 3)], last_seq: Some(80), ..Default::default() }).unwrap();
        m.append(&VersionEdit { log_number: Some(9), next_file: Some(11), clock: Some(123), ..Default::default() }).unwrap();
        let st = load_manifest(d.path()).unwrap().unwrap();
        assert_eq!(st.files, vec![desc(1, 4, "d", "f")]);
        assert_eq!((st.log_number, st.next_file, st.last_seq, st.clock, st.manifest_number, st.edits), (9, 11, 80, 123, 1, 3));

        // 删除不存在的文件 = 损坏
        m.append(&VersionEdit { deleted: vec![(3, 77)], ..Default::default() }).unwrap();
        assert!(load_manifest(d.path()).unwrap_err().is_corruption());
    }

    #[test]
    fn current_file_validation() {
        let d = TempDir::new("current");
        for bad in ["", "MANIFEST-000001", "MANIFEST-1\n", "../../etc/passwd\n", "MANIFEST-00000a\n", "MANIFEST-000001\n\n", "MANIFEST-99999999999999999999\n", "MANIFEST-000001/../x\n"] {
            std::fs::write(d.path().join("CURRENT"), bad).unwrap();
            assert!(read_current(d.path()).unwrap_err().is_corruption(), "{bad:?}");
        }
        std::fs::write(d.path().join("CURRENT"), "MANIFEST-000042\n").unwrap();
        assert_eq!(read_current(d.path()).unwrap().as_deref(), Some("MANIFEST-000042"));
        // 回归：文件编号超过 999999 后名字变成 7 位，必须仍然能识别
        std::fs::write(d.path().join("CURRENT"), "MANIFEST-1000000\n").unwrap();
        assert_eq!(read_current(d.path()).unwrap().as_deref(), Some("MANIFEST-1000000"));
        std::fs::write(d.path().join("CURRENT"), "MANIFEST-000042\n").unwrap();
        // CURRENT 指向不存在的清单
        assert!(load_manifest(d.path()).unwrap_err().is_corruption());
    }

    #[test]
    fn torn_manifest_tail_is_tolerated_but_middle_damage_is_not() {
        let d = TempDir::new("manifest-torn");
        let snap = VersionEdit { log_number: Some(2), next_file: Some(10), clear_all: true, ..Default::default() };
        let mut m = Manifest::create(d.path(), 1, &snap, None).unwrap();
        m.append(&VersionEdit { added: vec![desc(1, 4, "d", "f")], ..Default::default() }).unwrap();
        m.append(&VersionEdit { added: vec![desc(1, 5, "g", "h")], ..Default::default() }).unwrap();
        let path = m.path().to_path_buf();
        drop(m);
        let full = std::fs::read(&path).unwrap();
        // 最后一条记录写了一半
        std::fs::write(&path, &full[..full.len() - 5]).unwrap();
        let st = load_manifest(d.path()).unwrap().unwrap();
        assert_eq!(st.files.len(), 1);
        // 中间的记录被破坏
        let mut m2 = full.clone();
        m2[40] ^= 0x10;
        std::fs::write(&path, &m2).unwrap();
        assert!(load_manifest(d.path()).unwrap_err().is_corruption());
        // 连快照都没有
        std::fs::write(&path, &full[..16]).unwrap();
        assert!(load_manifest(d.path()).unwrap_err().is_corruption());
    }
}
