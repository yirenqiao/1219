//! SSTable：不可变的有序文件。
//!
//! ```text
//! [数据块 | CRC-32C]…  [过滤器块 | CRC]  [索引块 | CRC]  [文件尾 48 字节]
//! 数据块   ：记录依次排列，每条 = varint 键长 | varint 值长 | 内部键 | 值
//! 索引块   ：块数 u32，每块一项 = varint 键长 | 该块最后一个内部键 | 偏移 u64 | 长度 u32
//! 过滤器块 ：布隆过滤器（建立在用户键上）
//! 文件尾   ：过滤器偏移 u64 | 过滤器长度 u32 | 索引偏移 u64 | 索引长度 u32 |
//!            记录数 u64 | 格式版本 u32 | 魔数 "STRATSST" | 以上 44 字节的 CRC-32C
//! ```

use super::bloom;
use super::cache::{Block, BlockCache};
use super::env::{Faults, WFile};
use super::format::{cmp_ikey, seek_ikey, split_ikey, user_key, TRAILER};
use super::iter::InternalIter;
use super::memtable::Found;
use crate::i18n::{Error, Result};
use crate::util::codec::{get_varint, put_len_prefixed, put_varint, Reader};
use crate::util::crc32c::crc32c;
use std::cmp::Ordering;
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Arc;

pub const SST_MAGIC: &[u8; 8] = b"STRATSST";
pub const SST_VERSION: u32 = 1;
pub const FOOTER_LEN: usize = 48;

pub fn sst_name(id: u64) -> String {
    format!("{:06}.sst", id)
}

/// 构建完成后的文件摘要。
#[derive(Clone, Debug)]
pub struct BuiltTable {
    pub size: u64,
    pub entries: u64,
    pub smallest: Vec<u8>,
    pub largest: Vec<u8>,
    pub min_seq: u64,
    pub max_seq: u64,
}

pub struct TableBuilder {
    f: WFile,
    path: PathBuf,
    block: Vec<u8>,
    block_size: usize,
    bloom_bits: usize,
    index: Vec<u8>,
    index_count: u32,
    hashes: Vec<u64>,
    last_key: Vec<u8>,
    smallest: Vec<u8>,
    entries: u64,
    min_seq: u64,
    max_seq: u64,
}

impl TableBuilder {
    pub fn create(path: &Path, block_size: usize, bloom_bits: usize, faults: Option<Arc<Faults>>) -> Result<TableBuilder> {
        let f = WFile::create(path, faults).map_err(|e| Error::io(path.display(), e))?;
        Ok(TableBuilder {
            f,
            path: path.to_path_buf(),
            block: Vec::with_capacity(block_size + 1024),
            block_size: block_size.max(64),
            bloom_bits,
            index: Vec::new(),
            index_count: 0,
            hashes: Vec::new(),
            last_key: Vec::new(),
            smallest: Vec::new(),
            entries: 0,
            min_seq: u64::MAX,
            max_seq: 0,
        })
    }

    fn io_err(&self, e: std::io::Error) -> Error {
        Error::io(self.path.display(), e)
    }

    /// 追加一条记录。内部键必须严格递增。
    pub fn add(&mut self, ikey: &[u8], value: &[u8]) -> Result<()> {
        debug_assert!(self.entries == 0 || cmp_ikey(&self.last_key, ikey) == Ordering::Less);
        let (user, seq, _) = split_ikey(ikey);
        if self.entries == 0 {
            self.smallest = ikey.to_vec();
            self.hashes.push(bloom::hash_key(user));
        } else if user_key(&self.last_key) != user {
            self.hashes.push(bloom::hash_key(user));
        }
        put_varint(&mut self.block, ikey.len() as u64);
        put_varint(&mut self.block, value.len() as u64);
        self.block.extend_from_slice(ikey);
        self.block.extend_from_slice(value);
        self.last_key.clear();
        self.last_key.extend_from_slice(ikey);
        self.entries += 1;
        self.min_seq = self.min_seq.min(seq);
        self.max_seq = self.max_seq.max(seq);
        if self.block.len() >= self.block_size {
            self.flush_block()?;
        }
        Ok(())
    }

    fn flush_block(&mut self) -> Result<()> {
        if self.block.is_empty() {
            return Ok(());
        }
        let off = self.f.len();
        let crc = crc32c(&self.block);
        let len = self.block.len();
        self.block.extend_from_slice(&crc.to_le_bytes());
        let res = self.f.write_all(&self.block);
        self.block.clear();
        res.map_err(|e| self.io_err(e))?;
        put_len_prefixed(&mut self.index, &self.last_key);
        self.index.extend_from_slice(&off.to_le_bytes());
        self.index.extend_from_slice(&(len as u32).to_le_bytes());
        self.index_count += 1;
        Ok(())
    }

    pub fn entries(&self) -> u64 {
        self.entries
    }

    /// 目前为止的文件大小估计（含未落盘的当前块）。
    pub fn estimated_size(&self) -> u64 {
        self.f.len() + self.block.len() as u64
    }

    /// 写入过滤器、索引和文件尾并 fsync。
    pub fn finish(mut self) -> Result<BuiltTable> {
        self.flush_block()?;
        let filter = bloom::build(&self.hashes, self.bloom_bits);
        let filter_off = self.f.len();
        let mut buf = filter;
        let filter_len = buf.len() as u32;
        let c = crc32c(&buf);
        buf.extend_from_slice(&c.to_le_bytes());
        self.f.write_all(&buf).map_err(|e| self.io_err(e))?;

        let index_off = self.f.len();
        let mut idx = Vec::with_capacity(self.index.len() + 8);
        idx.extend_from_slice(&self.index_count.to_le_bytes());
        idx.extend_from_slice(&self.index);
        let index_len = idx.len() as u32;
        let c = crc32c(&idx);
        idx.extend_from_slice(&c.to_le_bytes());
        self.f.write_all(&idx).map_err(|e| self.io_err(e))?;

        let mut footer = Vec::with_capacity(FOOTER_LEN);
        footer.extend_from_slice(&filter_off.to_le_bytes());
        footer.extend_from_slice(&filter_len.to_le_bytes());
        footer.extend_from_slice(&index_off.to_le_bytes());
        footer.extend_from_slice(&index_len.to_le_bytes());
        footer.extend_from_slice(&self.entries.to_le_bytes());
        footer.extend_from_slice(&SST_VERSION.to_le_bytes());
        footer.extend_from_slice(SST_MAGIC);
        let c = crc32c(&footer);
        footer.extend_from_slice(&c.to_le_bytes());
        self.f.write_all(&footer).map_err(|e| self.io_err(e))?;
        self.f.sync().map_err(|e| self.io_err(e))?;
        Ok(BuiltTable { size: self.f.len(), entries: self.entries, smallest: self.smallest, largest: self.last_key, min_seq: if self.entries == 0 { 0 } else { self.min_seq }, max_seq: self.max_seq })
    }

    /// 放弃构建并删除半成品。
    pub fn abandon(self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

struct IndexEntry {
    last_key: Vec<u8>,
    off: u64,
    len: u32,
}

/// 全文件校验的统计。
#[derive(Default, Debug, Clone)]
pub struct TableCheck {
    pub blocks: u64,
    pub entries: u64,
    pub bytes: u64,
}

pub struct Table {
    file: File,
    pub id: u64,
    pub size: u64,
    pub entries: u64,
    path: PathBuf,
    name: String,
    index: Vec<IndexEntry>,
    filter: Vec<u8>,
    data_end: u64,
    /// 置位后，最后一个引用释放时删除文件。
    obsolete: AtomicBool,
    cache: Option<Arc<BlockCache>>,
}

impl Drop for Table {
    fn drop(&mut self) {
        if self.obsolete.load(AtomicOrdering::Acquire) {
            let _ = std::fs::remove_file(&self.path);
            if let Some(c) = &self.cache {
                c.evict_file(self.id);
            }
        }
    }
}

fn parse_block(data: Vec<u8>) -> Option<Block> {
    let mut offsets = Vec::new();
    let mut pos = 0usize;
    while pos < data.len() {
        offsets.push(pos as u32);
        let (kl, n1) = get_varint(&data[pos..])?;
        let (vl, n2) = get_varint(&data[pos + n1..])?;
        let start = pos + n1 + n2;
        if kl < TRAILER as u64 || kl > data.len() as u64 || vl > data.len() as u64 {
            return None;
        }
        let end = start.checked_add(kl as usize)?.checked_add(vl as usize)?;
        if end > data.len() {
            return None;
        }
        pos = end;
    }
    if offsets.is_empty() {
        return None;
    }
    Some(Block { data, offsets })
}

impl Block {
    /// 第 i 条记录的 (内部键, 值)。偏移在解析时已经校验过。
    pub fn entry(&self, i: usize) -> (&[u8], &[u8]) {
        let pos = self.offsets[i] as usize;
        let (kl, n1) = get_varint(&self.data[pos..]).unwrap_or((0, 1));
        let (vl, n2) = get_varint(&self.data[pos + n1..]).unwrap_or((0, 1));
        let ks = pos + n1 + n2;
        let vs = ks + kl as usize;
        (&self.data[ks..vs], &self.data[vs..vs + vl as usize])
    }

    pub fn len(&self) -> usize {
        self.offsets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.offsets.is_empty()
    }

    /// 第一条内部键 >= target 的记录下标；都小于则返回 len。
    pub fn lower_bound(&self, target: &[u8]) -> usize {
        let (mut lo, mut hi) = (0usize, self.offsets.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            if cmp_ikey(self.entry(mid).0, target) == Ordering::Less {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }
}

impl Table {
    fn corrupt(name: &str, detail: &str) -> Error {
        Error::corruption("err.corrupt.sst_content", vec![("file", name.to_string()), ("detail", detail.to_string())])
    }

    pub fn open(path: &Path, id: u64, cache: Option<Arc<BlockCache>>) -> Result<Table> {
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let file = File::open(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                Error::corruption("err.corrupt.missing_file", vec![("file", name.clone())])
            } else {
                Error::io(path.display(), e)
            }
        })?;
        let size = file.metadata().map_err(|e| Error::io(path.display(), e))?.len();
        let bad_footer = || Error::corruption("err.corrupt.sst_footer", vec![("file", name.clone())]);
        if size < FOOTER_LEN as u64 {
            return Err(bad_footer());
        }
        let mut footer = [0u8; FOOTER_LEN];
        file.read_exact_at(&mut footer, size - FOOTER_LEN as u64).map_err(|e| Error::io(path.display(), e))?;
        let stored = u32::from_le_bytes([footer[44], footer[45], footer[46], footer[47]]);
        if crc32c(&footer[..44]) != stored || &footer[36..44] != SST_MAGIC {
            return Err(bad_footer());
        }
        let mut r = Reader::new(&footer);
        let filter_off = r.u64().unwrap_or(0);
        let filter_len = r.u32().unwrap_or(0) as u64;
        let index_off = r.u64().unwrap_or(0);
        let index_len = r.u32().unwrap_or(0) as u64;
        let entries = r.u64().unwrap_or(0);
        let version = r.u32().unwrap_or(0);
        if version != SST_VERSION {
            return Err(Error::new("unsupported", "err.sst_version", vec![("file", name.clone()), ("version", version.to_string())]));
        }
        let body = size - FOOTER_LEN as u64;
        if filter_off.checked_add(filter_len + 4) != Some(index_off) || index_off.checked_add(index_len + 4) != Some(body) || index_len < 4 {
            return Err(bad_footer());
        }
        let read_checked = |off: u64, len: u64| -> Result<Vec<u8>> {
            let mut buf = vec![0u8; len as usize + 4];
            file.read_exact_at(&mut buf, off).map_err(|e| Error::io(path.display(), e))?;
            let (data, c) = buf.split_at(len as usize);
            if crc32c(data) != u32::from_le_bytes([c[0], c[1], c[2], c[3]]) {
                return Err(Error::corruption("err.corrupt.sst_block", vec![("file", name.clone()), ("offset", off.to_string())]));
            }
            buf.truncate(len as usize);
            Ok(buf)
        };
        let filter = read_checked(filter_off, filter_len)?;
        let idx_raw = read_checked(index_off, index_len)?;
        let mut r = Reader::new(&idx_raw);
        let count = r.u32().ok_or_else(|| Self::corrupt(&name, "index header"))? as usize;
        if count > idx_raw.len() / 13 + 1 {
            return Err(Self::corrupt(&name, "index count"));
        }
        let mut index = Vec::with_capacity(count);
        let mut expect_off = 0u64;
        for _ in 0..count {
            let key = r.len_prefixed().ok_or_else(|| Self::corrupt(&name, "index key"))?;
            let off = r.u64().ok_or_else(|| Self::corrupt(&name, "index offset"))?;
            let len = r.u32().ok_or_else(|| Self::corrupt(&name, "index length"))?;
            if key.len() < TRAILER || off != expect_off || len == 0 {
                return Err(Self::corrupt(&name, "index entry"));
            }
            if let Some(prev) = index.last() {
                let prev: &IndexEntry = prev;
                if cmp_ikey(&prev.last_key, key) != Ordering::Less {
                    return Err(Self::corrupt(&name, "index order"));
                }
            }
            expect_off = off + len as u64 + 4;
            index.push(IndexEntry { last_key: key.to_vec(), off, len });
        }
        if !r.is_empty() || expect_off != filter_off || (count == 0) != (entries == 0) {
            return Err(Self::corrupt(&name, "index layout"));
        }
        Ok(Table { file, id, size, entries, path: path.to_path_buf(), name, index, filter, data_end: filter_off, obsolete: AtomicBool::new(false), cache })
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn mark_obsolete(&self) {
        self.obsolete.store(true, AtomicOrdering::Release);
    }

    pub fn block_count(&self) -> usize {
        self.index.len()
    }

    /// 索引与过滤器占用的内存。
    pub fn memory_bytes(&self) -> usize {
        self.filter.len() + self.index.iter().map(|e| e.last_key.len() + 40).sum::<usize>()
    }

    fn load_block(&self, i: usize) -> Result<Block> {
        let e = &self.index[i];
        let mut buf = vec![0u8; e.len as usize + 4];
        self.file.read_exact_at(&mut buf, e.off).map_err(|err| {
            if err.kind() == std::io::ErrorKind::UnexpectedEof {
                Error::corruption("err.corrupt.sst_block", vec![("file", self.name.clone()), ("offset", e.off.to_string())])
            } else {
                Error::io(self.path.display(), err)
            }
        })?;
        let (data, c) = buf.split_at(e.len as usize);
        if crc32c(data) != u32::from_le_bytes([c[0], c[1], c[2], c[3]]) {
            return Err(Error::corruption("err.corrupt.sst_block", vec![("file", self.name.clone()), ("offset", e.off.to_string())]));
        }
        buf.truncate(e.len as usize);
        parse_block(buf).ok_or_else(|| Self::corrupt(&self.name, "block layout"))
    }

    /// 读取第 i 个数据块（先查缓存；`fill_cache` 为 false 时不写入缓存）。
    pub fn block(&self, i: usize, fill_cache: bool) -> Result<Arc<Block>> {
        let off = self.index[i].off;
        if let Some(c) = &self.cache {
            if let Some(b) = c.get(self.id, off) {
                return Ok(b);
            }
        }
        let b = Arc::new(self.load_block(i)?);
        if fill_cache {
            if let Some(c) = &self.cache {
                c.insert(self.id, off, b.clone());
            }
        }
        Ok(b)
    }

    /// 第一个“最后一个键 >= target”的块下标。
    fn find_block(&self, target: &[u8]) -> usize {
        let (mut lo, mut hi) = (0usize, self.index.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            if cmp_ikey(&self.index[mid].last_key, target) == Ordering::Less {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    pub fn may_contain(&self, user: &[u8]) -> bool {
        bloom::may_contain(&self.filter, bloom::hash_key(user))
    }

    /// 查找 `user` 在序列号 <= `seq` 范围内最新的版本。
    pub fn get(&self, user: &[u8], seq: u64) -> Result<Option<Found>> {
        if !self.may_contain(user) {
            return Ok(None);
        }
        let target = seek_ikey(user, seq);
        let bi = self.find_block(&target);
        if bi >= self.index.len() {
            return Ok(None);
        }
        let block = self.block(bi, true)?;
        let pos = block.lower_bound(&target);
        if pos >= block.len() {
            return Ok(None);
        }
        let (k, v) = block.entry(pos);
        let (u, s, kind) = split_ikey(k);
        if u != user {
            return Ok(None);
        }
        Ok(Some(Found { seq: s, kind, value: v.to_vec() }))
    }

    /// 完整校验：每个数据块的校验和、键的顺序、索引与记录数、布隆过滤器的成员关系。
    pub fn verify(&self) -> Result<TableCheck> {
        let mut chk = TableCheck::default();
        let mut prev: Vec<u8> = Vec::new();
        for i in 0..self.index.len() {
            let b = self.load_block(i)?;
            chk.blocks += 1;
            chk.bytes += b.data.len() as u64 + 4;
            for j in 0..b.len() {
                let (k, v) = b.entry(j);
                if !prev.is_empty() && cmp_ikey(&prev, k) != Ordering::Less {
                    return Err(Self::corrupt(&self.name, "key order"));
                }
                let (u, _, kind) = split_ikey(k);
                if kind > 1 {
                    return Err(Self::corrupt(&self.name, "entry kind"));
                }
                if kind == 1 && super::format::decode_value(v).is_none() {
                    return Err(Self::corrupt(&self.name, "value encoding"));
                }
                if !self.may_contain(u) {
                    return Err(Self::corrupt(&self.name, "bloom filter"));
                }
                prev.clear();
                prev.extend_from_slice(k);
                chk.entries += 1;
            }
            if cmp_ikey(&prev, &self.index[i].last_key) != Ordering::Equal {
                return Err(Self::corrupt(&self.name, "index key"));
            }
        }
        if chk.entries != self.entries {
            return Err(Self::corrupt(&self.name, "entry count"));
        }
        chk.bytes = self.size;
        let _ = self.data_end;
        Ok(chk)
    }

    /// 文件里第一个和最后一个内部键（校验清单时使用）。
    pub fn key_range(&self) -> Result<Option<(Vec<u8>, Vec<u8>)>> {
        if self.index.is_empty() {
            return Ok(None);
        }
        let first = self.load_block(0)?;
        Ok(Some((first.entry(0).0.to_vec(), self.index[self.index.len() - 1].last_key.clone())))
    }
}

/// 表迭代器：索引定位到块，块内顺序前进。
pub struct TableIter {
    table: Arc<Table>,
    fill_cache: bool,
    block_idx: usize,
    block: Option<Arc<Block>>,
    pos: usize,
}

impl TableIter {
    pub fn new(table: Arc<Table>, fill_cache: bool) -> TableIter {
        TableIter { table, fill_cache, block_idx: 0, block: None, pos: 0 }
    }

    fn load(&mut self, idx: usize) -> Result<()> {
        self.block_idx = idx;
        self.pos = 0;
        if idx >= self.table.index.len() {
            self.block = None;
            return Ok(());
        }
        match self.table.block(idx, self.fill_cache) {
            Ok(b) => {
                self.block = Some(b);
                Ok(())
            }
            Err(e) => {
                self.block = None;
                Err(e)
            }
        }
    }
}

impl InternalIter for TableIter {
    fn seek_to_first(&mut self) -> Result<()> {
        self.load(0)
    }

    fn seek(&mut self, target: &[u8]) -> Result<()> {
        let bi = self.table.find_block(target);
        self.load(bi)?;
        if let Some(b) = &self.block {
            self.pos = b.lower_bound(target);
            // 块的最后一个键 >= target，所以一定落在块内
            if self.pos >= b.len() {
                let next = self.block_idx + 1;
                self.load(next)?;
            }
        }
        Ok(())
    }

    fn valid(&self) -> bool {
        self.block.is_some()
    }

    fn key(&self) -> &[u8] {
        self.block.as_ref().map(|b| b.entry(self.pos).0).unwrap_or(&[])
    }

    fn value(&self) -> &[u8] {
        self.block.as_ref().map(|b| b.entry(self.pos).1).unwrap_or(&[])
    }

    fn next(&mut self) -> Result<()> {
        let len = match &self.block {
            Some(b) => b.len(),
            None => return Ok(()),
        };
        self.pos += 1;
        if self.pos >= len {
            let next = self.block_idx + 1;
            self.load(next)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::format::{encode_value, make_ikey, KIND_DEL, KIND_PUT};
    use crate::engine::testutil::TempDir;
    use crate::util::rng::Rng;

    type Items = Vec<(Vec<u8>, Vec<u8>)>;

    fn build(path: &Path, n: usize, block_size: usize) -> (BuiltTable, Items) {
        let mut b = TableBuilder::create(path, block_size, 10, None).unwrap();
        let mut items = Vec::new();
        let mut rng = Rng::new(11);
        for i in 0..n {
            let user = format!("key{:06}", i);
            // 每个键两个版本，偶尔带删除标记和大值
            let k2 = make_ikey(user.as_bytes(), 10_000 + i as u64, if i % 7 == 0 { KIND_DEL } else { KIND_PUT });
            let v2 = if i % 7 == 0 { vec![] } else { encode_value(0, &rng.bytes((i % 300) + if i % 97 == 0 { 20_000 } else { 0 })) };
            let k1 = make_ikey(user.as_bytes(), 10 + i as u64, KIND_PUT);
            let v1 = encode_value(5, b"old");
            b.add(&k2, &v2).unwrap();
            b.add(&k1, &v1).unwrap();
            items.push((k2, v2));
            items.push((k1, v1));
        }
        (b.finish().unwrap(), items)
    }

    #[test]
    fn roundtrip_get_iter_verify() {
        let d = TempDir::new("sst-rt");
        let p = d.path().join(sst_name(1));
        let (meta, items) = build(&p, 2000, 1024);
        assert_eq!(meta.entries, 4000);
        assert_eq!(meta.size, std::fs::metadata(&p).unwrap().len());
        assert_eq!(meta.smallest, items[0].0);
        assert_eq!(meta.largest, items.last().unwrap().0);
        assert_eq!((meta.min_seq, meta.max_seq), (10, 11_999));
        let cache = Arc::new(BlockCache::new(1 << 20));
        let t = Arc::new(Table::open(&p, 1, Some(cache.clone())).unwrap());
        assert!(t.block_count() > 50);
        let chk = t.verify().unwrap();
        assert_eq!(chk.entries, 4000);
        assert_eq!(t.key_range().unwrap().unwrap(), (meta.smallest.clone(), meta.largest.clone()));

        // 点查：最新版本、快照版本、不存在的键
        for i in (0..2000).step_by(13) {
            let user = format!("key{:06}", i);
            let f = t.get(user.as_bytes(), u64::MAX >> 8).unwrap().unwrap();
            assert_eq!(f.seq, 10_000 + i as u64);
            assert_eq!(f.kind, if i % 7 == 0 { KIND_DEL } else { KIND_PUT });
            let old = t.get(user.as_bytes(), 9_999).unwrap().unwrap();
            assert_eq!((old.seq, old.value), (10 + i as u64, encode_value(5, b"old")));
            assert!(t.get(user.as_bytes(), 5).unwrap().is_none());
        }
        assert!(t.get(b"key", u64::MAX >> 8).unwrap().is_none());
        assert!(t.get(b"zzz", u64::MAX >> 8).unwrap().is_none());
        assert!(t.get(b"key000000x", u64::MAX >> 8).unwrap().is_none());
        assert!(cache.hits.load(AtomicOrdering::Relaxed) > 0);

        // 全量迭代
        let mut it = TableIter::new(t.clone(), false);
        it.seek_to_first().unwrap();
        let mut got = Vec::new();
        while it.valid() {
            got.push((it.key().to_vec(), it.value().to_vec()));
            it.next().unwrap();
        }
        assert_eq!(got, items);

        // 从任意位置 seek
        let mut rng = Rng::new(3);
        for _ in 0..300 {
            let idx = rng.below(items.len() as u64) as usize;
            it.seek(&items[idx].0).unwrap();
            assert!(it.valid());
            assert_eq!(it.key(), &items[idx].0[..]);
            let user = format!("key{:06}", rng.below(2100));
            let target = seek_ikey(user.as_bytes(), rng.below(13_000));
            it.seek(&target).unwrap();
            let expect = items.iter().find(|(k, _)| cmp_ikey(k, &target) != Ordering::Less);
            match expect {
                Some((k, _)) => assert_eq!(it.key(), &k[..]),
                None => assert!(!it.valid()),
            }
        }
    }

    #[test]
    fn empty_table() {
        let d = TempDir::new("sst-empty");
        let p = d.path().join(sst_name(1));
        let meta = TableBuilder::create(&p, 4096, 10, None).unwrap().finish().unwrap();
        assert_eq!(meta.entries, 0);
        let t = Arc::new(Table::open(&p, 1, None).unwrap());
        assert_eq!(t.verify().unwrap().entries, 0);
        assert!(t.get(b"a", 1).unwrap().is_none());
        let mut it = TableIter::new(t, false);
        it.seek_to_first().unwrap();
        assert!(!it.valid());
    }

    /// 在每个偏移截断、在大量位置翻转比特：open 或 verify 必须报错，绝不 panic、绝不接受。
    #[test]
    fn truncation_and_bit_flips_are_detected() {
        let d = TempDir::new("sst-corrupt");
        let p = d.path().join(sst_name(1));
        let (_, items) = build(&p, 150, 512);
        let full = std::fs::read(&p).unwrap();
        let q = d.path().join(sst_name(2));

        let check = |bytes: &[u8], what: &str| {
            std::fs::write(&q, bytes).unwrap();
            let t = match Table::open(&q, 2, None) {
                Err(e) => {
                    assert!(e.is_corruption(), "{what}: {e}");
                    return;
                }
                Ok(t) => Arc::new(t),
            };
            let v = t.verify();
            assert!(v.is_err(), "{what}: verify 没有发现损坏");
            // 即使不跑 verify，读路径也不能返回错误的数据：要么报错，要么与原始内容一致
            let mut it = TableIter::new(t.clone(), false);
            let mut i = 0;
            if it.seek_to_first().is_ok() {
                while it.valid() {
                    assert!(i < items.len(), "{what}: 多出了记录");
                    assert_eq!(it.key(), &items[i].0[..], "{what}: 键被悄悄改变");
                    assert_eq!(it.value(), &items[i].1[..], "{what}: 值被悄悄改变");
                    i += 1;
                    if it.next().is_err() {
                        break;
                    }
                }
            }
        };

        for cut in (0..full.len()).step_by(7).chain(full.len() - 60..full.len()) {
            check(&full[..cut], &format!("截断到 {cut}"));
        }
        let mut rng = Rng::new(99);
        let mut positions: Vec<usize> = (0..full.len()).step_by(11).collect();
        positions.extend(full.len() - FOOTER_LEN - 200..full.len());
        for pos in positions {
            let mut m = full.clone();
            m[pos] ^= 1 << rng.below(8);
            check(&m, &format!("翻转 {pos}"));
        }
        // 尾部追加垃圾
        let mut m = full.clone();
        m.extend_from_slice(b"garbage");
        check(&m, "追加垃圾");
    }

    #[test]
    fn disk_full_while_building_is_an_error_not_a_panic() {
        let d = TempDir::new("sst-full");
        let p = d.path().join(sst_name(1));
        let faults = Arc::new(Faults::default());
        faults.write_budget.store(3000, AtomicOrdering::SeqCst);
        let mut b = TableBuilder::create(&p, 512, 10, Some(faults)).unwrap();
        let mut failed = false;
        for i in 0..1000u64 {
            if b.add(&make_ikey(format!("k{:05}", i).as_bytes(), i + 1, KIND_PUT), &encode_value(0, &[1u8; 50])).is_err() {
                failed = true;
                break;
            }
        }
        assert!(failed);
        b.abandon();
        assert!(!p.exists());
    }
}
