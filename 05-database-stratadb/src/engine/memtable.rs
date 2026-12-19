//! 内存表：有序映射（标准库 B 树），键是 (用户键, 序列号倒序)。

use super::format::{make_ikey, pack, KIND_DEL, KIND_PUT};
use std::collections::BTreeMap;
use std::ops::Bound;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::RwLock;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct MemKey {
    user: Vec<u8>,
    /// `!pack(seq, kind)`：升序即“新版本在前”。
    inv: u64,
}

/// 每条记录的固定开销估算（B 树节点、Vec 头等）。
const ENTRY_OVERHEAD: usize = 64;

pub struct MemTable {
    map: RwLock<BTreeMap<MemKey, Vec<u8>>>,
    size: AtomicUsize,
    entries: AtomicUsize,
    max_seq: AtomicU64,
    /// 这个内存表对应的 WAL 文件编号。
    pub wal_number: u64,
}

/// 一次查找的结果：最新的可见版本。
pub struct Found {
    pub seq: u64,
    pub kind: u8,
    /// 已编码的值（过期时间 + 内容）；删除标记为空。
    pub value: Vec<u8>,
}

impl MemTable {
    pub fn new(wal_number: u64) -> MemTable {
        MemTable { map: RwLock::new(BTreeMap::new()), size: AtomicUsize::new(0), entries: AtomicUsize::new(0), max_seq: AtomicU64::new(0), wal_number }
    }

    pub fn approx_size(&self) -> usize {
        self.size.load(Ordering::Relaxed)
    }

    pub fn entries(&self) -> usize {
        self.entries.load(Ordering::Relaxed)
    }

    pub fn is_empty(&self) -> bool {
        self.entries() == 0
    }

    pub fn max_seq(&self) -> u64 {
        self.max_seq.load(Ordering::Relaxed)
    }

    /// 批量插入（一次加锁）。`items` 为 (用户键, 序列号, 类型, 已编码的值)。
    pub fn insert_many(&self, items: Vec<(Vec<u8>, u64, u8, Vec<u8>)>) {
        let mut added = 0usize;
        let mut max_seq = 0u64;
        let n = items.len();
        {
            let mut map = self.map.write().unwrap_or_else(|e| e.into_inner());
            for (user, seq, kind, value) in items {
                added += user.len() + value.len() + ENTRY_OVERHEAD;
                max_seq = max_seq.max(seq);
                map.insert(MemKey { user, inv: !pack(seq, kind) }, value);
            }
        }
        self.size.fetch_add(added, Ordering::Relaxed);
        self.entries.fetch_add(n, Ordering::Relaxed);
        self.max_seq.fetch_max(max_seq, Ordering::Relaxed);
    }

    pub fn put(&self, user: &[u8], seq: u64, value_enc: Vec<u8>) {
        self.insert_many(vec![(user.to_vec(), seq, KIND_PUT, value_enc)]);
    }

    pub fn delete(&self, user: &[u8], seq: u64) {
        self.insert_many(vec![(user.to_vec(), seq, KIND_DEL, Vec::new())]);
    }

    /// 查找 `user` 在序列号 <= `seq` 范围内最新的版本。
    pub fn get(&self, user: &[u8], seq: u64) -> Option<Found> {
        let map = self.map.read().unwrap_or_else(|e| e.into_inner());
        let start = MemKey { user: user.to_vec(), inv: !pack(seq, 0xff) };
        let (k, v) = map.range(start..).next()?;
        if k.user != user {
            return None;
        }
        let packed = !k.inv;
        Some(Found { seq: packed >> 8, kind: packed as u8, value: v.clone() })
    }

    /// 从内部键 `after`（不含）或 `from`（含）开始，取最多 `limit` 条 (内部键, 值)。
    /// 迭代器分批调用它，这样不用在两次调用之间持有锁。
    pub fn fetch(&self, from: Option<(&[u8], u64)>, after: bool, limit: usize, out: &mut Vec<(Vec<u8>, Vec<u8>)>) {
        let map = self.map.read().unwrap_or_else(|e| e.into_inner());
        let lower = match from {
            None => Bound::Unbounded,
            Some((user, inv)) => {
                let k = MemKey { user: user.to_vec(), inv };
                if after {
                    Bound::Excluded(k)
                } else {
                    Bound::Included(k)
                }
            }
        };
        for (k, v) in map.range((lower, Bound::Unbounded)).take(limit) {
            let packed = !k.inv;
            out.push((make_ikey(&k.user, packed >> 8, packed as u8), v.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::format::{encode_value, split_ikey};

    #[test]
    fn versions_and_snapshots() {
        let m = MemTable::new(1);
        m.put(b"a", 1, encode_value(0, b"v1"));
        m.put(b"a", 5, encode_value(0, b"v5"));
        m.delete(b"a", 8);
        m.put(b"ab", 3, encode_value(0, b"x"));
        assert!(m.get(b"a", 0).is_none());
        assert_eq!(m.get(b"a", 1).unwrap().value, encode_value(0, b"v1"));
        assert_eq!(m.get(b"a", 4).unwrap().seq, 1);
        assert_eq!(m.get(b"a", 7).unwrap().seq, 5);
        let f = m.get(b"a", 100).unwrap();
        assert_eq!((f.seq, f.kind), (8, KIND_DEL));
        assert!(m.get(b"aa", 100).is_none());
        assert_eq!(m.get(b"ab", 100).unwrap().seq, 3);
        assert_eq!(m.entries(), 4);
        assert_eq!(m.max_seq(), 8);
        assert!(m.approx_size() > 0);
    }

    #[test]
    fn fetch_in_order_and_resumable() {
        let m = MemTable::new(1);
        for i in 0..100u64 {
            m.put(format!("k{:03}", i % 25).as_bytes(), i + 1, encode_value(0, b"v"));
        }
        let mut all = Vec::new();
        let mut cursor: Option<(Vec<u8>, u64)> = None;
        loop {
            let mut chunk = Vec::new();
            match &cursor {
                None => m.fetch(None, false, 7, &mut chunk),
                Some((u, inv)) => m.fetch(Some((u, *inv)), true, 7, &mut chunk),
            }
            if chunk.is_empty() {
                break;
            }
            let (u, s, k) = split_ikey(&chunk.last().unwrap().0);
            cursor = Some((u.to_vec(), !pack(s, k)));
            all.extend(chunk);
        }
        assert_eq!(all.len(), 100);
        for w in all.windows(2) {
            assert_eq!(crate::engine::format::cmp_ikey(&w[0].0, &w[1].0), std::cmp::Ordering::Less);
        }
    }
}
